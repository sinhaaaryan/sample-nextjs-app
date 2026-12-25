import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, mkdir, readFile, readlink } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import type { FileDiff, GitState, Unit } from '@shared/types'

const READ_TIMEOUT = 30_000
/** Commits may run hooks, and new worktrees may be large. */
const WRITE_TIMEOUT = 300_000
const MAX_READ = 1_000_000
const MAX_FILES_READ = 500
/** Files looked at together. */
const BATCH = 256
const REVIEW_ATTEMPTS = 3
const MAX_PATCH = 1_000_000

export class GitError extends Error {}

interface RunOptions {
  write?: boolean
  input?: string
}

function git(cwd: string, args: string[], options: RunOptions = {}): Promise<string> {
  return new Promise((done, reject) => {
    const child = execFile(
      'git',
      ['-c', 'core.quotepath=off', ...args],
      {
        cwd,
        timeout: options.write ? WRITE_TIMEOUT : READ_TIMEOUT,
        maxBuffer: 256 * 1024 * 1024,
        env: {
          ...process.env,
          GIT_DIR: undefined,
          GIT_WORK_TREE: undefined,
          GIT_INDEX_FILE: undefined,
          LC_ALL: 'C',
          GIT_TERMINAL_PROMPT: '0',
          // Reading must never take the index lock away from an agent that is committing.
          ...(options.write ? {} : { GIT_OPTIONAL_LOCKS: '0' }),
        },
      },
      (error, stdout, stderr) => {
        if (!error) return done(stdout)
        const said = (stderr.trim() || stdout.trim()).replace(/^(fatal|error): /, '')
        reject(new GitError(error.killed ? `git ${args[0]} took too long.` : said || error.message))
      },
    )
    child.stdin?.on('error', () => {})
    child.stdin?.end(options.input ?? '')
  })
}

const tryGit = (cwd: string, args: string[]): Promise<string | undefined> => git(cwd, args).catch(() => undefined)

/** Path of `cwd` inside its repository: '' at the top, 'packages/app/' below. Undefined outside a work tree. */
async function prefixOf(cwd: string): Promise<string | undefined> {
  const out = await tryGit(cwd, ['rev-parse', '--is-inside-work-tree', '--show-prefix'])
  if (out === undefined) return undefined
  const [inside, prefix] = out.split('\n')
  return inside === 'true' ? (prefix ?? '') : undefined
}

/** What to compare the working tree with: HEAD, or the empty tree in a repository without commits. */
async function baseOf(cwd: string): Promise<{ base: string; head?: string }> {
  const head = (await tryGit(cwd, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']))?.trim()
  if (head) return { base: head, head }
  return { base: (await git(cwd, ['hash-object', '-t', 'tree', '--stdin'])).trim() }
}

export interface Survey {
  git: GitState
  /** Changed files, relative to the surveyed directory. */
  files: string[]
  head?: string
  /** Differs whenever the uncommitted changes differ. */
  fingerprint: string
}

/** The state of a directory, limited to what lies inside it. Undefined when it is not in a git repository. */
export async function survey(cwd: string): Promise<Survey | undefined> {
  const prefix = await prefixOf(cwd)
  if (prefix === undefined) return undefined
  const { base, head } = await baseOf(cwd)
  const [status, numstat] = await Promise.all([
    git(cwd, ['status', '--porcelain=v2', '--branch', '-z', '--untracked-files=all', '--no-renames', '--', '.']),
    git(cwd, ['diff', '--numstat', '-z', '--no-renames', '--no-ext-diff', '--relative', base, '--', '.']),
  ])

  const state: GitState = { branch: 'HEAD', ahead: 0, behind: 0, changedFiles: 0, insertions: 0, deletions: 0 }
  const files: string[] = []
  const untracked = new Set<string>()
  for (const entry of status.split('\0')) {
    if (entry.startsWith('# branch.head ')) {
      const name = entry.slice('# branch.head '.length)
      state.branch = name === '(detached)' ? (head?.slice(0, 7) ?? 'HEAD') : name
    } else if (entry.startsWith('# branch.ab ')) {
      const [, ahead, behind] = /\+(\d+) -(\d+)/.exec(entry) ?? []
      state.ahead = Number(ahead ?? 0)
      state.behind = Number(behind ?? 0)
    } else if (/^[1u?] /.test(entry)) {
      const fields = { '1': 8, u: 10, '?': 1 }[entry[0] as '1' | 'u' | '?']
      const path = entry.split(' ').slice(fields).join(' ').slice(prefix.length)
      files.push(path)
      if (entry[0] === '?') untracked.add(path)
    }
  }
  state.changedFiles = files.length

  for (const line of numstat.split('\0')) {
    const [plus, minus] = line.split('\t')
    state.insertions += Number(plus) || 0
    state.deletions += Number(minus) || 0
  }
  const hash = createHash('sha1').update(status.replace(/# branch[^\0]*\0/g, '')).update(numstat)
  // Status and numstat stay the same when a changed line changes again, so what the files hold counts as well.
  const stats = (paths: string[]) => Promise.all(paths.map((path) => lstat(join(cwd, path)).catch(() => undefined)))
  for (let at = 0; at < files.length; at += BATCH) {
    const batch = files.slice(at, at + BATCH)
    for (const [i, stat] of (await stats(batch)).entries()) {
      const path = batch[i]!
      const readable = at + i < MAX_FILES_READ && stat?.isFile() && stat.size <= MAX_READ
      const content = readable ? await readFile(join(cwd, path)).catch(() => undefined) : undefined
      hash.update(`${path}\0${stat?.size}\0`).update(content ?? `${stat?.mtimeMs}`)
      if (content && untracked.has(path) && !isBinary(content)) state.insertions += countLines(content)
    }
  }
  return { git: state, files, head, fingerprint: hash.digest('hex') }
}

function countLines(content: Buffer): number {
  let lines = 0
  for (const byte of content) if (byte === 10) lines++
  return content.length > 0 && content.at(-1) !== 10 ? lines + 1 : lines
}

/** Everything uncommitted, and the fingerprint of exactly that. */
export async function review(cwd: string): Promise<{ files: FileDiff[]; state: string }> {
  let state = (await survey(cwd))?.fingerprint
  for (let attempt = 1; ; attempt++) {
    const files = await diff(cwd)
    const now = (await survey(cwd))?.fingerprint
    if (now !== undefined && now === state) return { files, state }
    // Somebody keeps writing, or this is no repository. An empty state matches nothing, so it cannot be committed.
    if (now === undefined || attempt === REVIEW_ATTEMPTS) return { files, state: '' }
    state = now
  }
}

const isBinary = (content: Buffer): boolean => content.subarray(0, 8000).includes(0)

/** Everything uncommitted below `cwd`, untracked files included. */
export async function diff(cwd: string): Promise<FileDiff[]> {
  if ((await prefixOf(cwd)) === undefined) return []
  const { base } = await baseOf(cwd)
  const [patch, others] = await Promise.all([
    git(cwd, [
      'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', '--src-prefix=a/', '--dst-prefix=b/',
      '--submodule=short', '--relative', base, '--', '.',
    ]),
    git(cwd, ['ls-files', '--others', '--exclude-standard', '-z', '--', '.']),
  ])
  const diffs = parsePatch(patch)
  const known = new Set(diffs.map((d) => d.path))
  const untracked = others.split('\0').filter((path) => path && !known.has(path))
  for (const [i, path] of untracked.entries()) {
    diffs.push(i < MAX_FILES_READ ? await diffOfNewFile(cwd, path) : { path, patch: '', status: 'added', insertions: 0, deletions: 0 })
  }
  return diffs.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
}

async function diffOfNewFile(cwd: string, path: string): Promise<FileDiff> {
  const result: FileDiff = { path, patch: '', status: 'added', insertions: 0, deletions: 0 }
  try {
    const full = join(cwd, path)
    const stat = await lstat(full)
    let content: Buffer
    if (stat.isSymbolicLink()) content = Buffer.from(await readlink(full))
    else if (stat.isFile() && stat.size <= MAX_READ) content = await readFile(full)
    else return result
    if (content.length === 0 || isBinary(content)) return result
    const text = content.toString('utf8')
    const lines = text.split('\n')
    const complete = lines.at(-1) === ''
    if (complete) lines.pop()
    result.insertions = lines.length
    result.patch = `@@ -0,0 +1${lines.length === 1 ? '' : `,${lines.length}`} @@\n${lines.map((l) => `+${l}\n`).join('')}${complete ? '' : '\\ No newline at end of file\n'}`
  } catch {
    // Gone again already; naming it is enough.
  }
  return result
}

export function parsePatch(patch: string): FileDiff[] {
  // Lines of content always start with a space, a sign or a backslash, so this only matches headers.
  return patch
    .split(/^(?=diff --git )/m)
    .filter((part) => part.startsWith('diff --git '))
    .map(parseFile)
}

function parseFile(part: string): FileDiff {
  const start = part.search(/^@@/m)
  const header = (start < 0 ? part : part.slice(0, start)).split('\n')
  const hunks = start < 0 ? '' : part.slice(start)
  const field = (name: string): string | undefined => header.find((line) => line.startsWith(name))?.slice(name.length)
  const side = (name: string): string | undefined => {
    const value = field(name)
    // git ends paths that contain spaces with a tab.
    const path = value === undefined ? undefined : unquote(value.replace(/\t$/, ''))
    return path === undefined || path === '/dev/null' ? undefined : path.slice(2)
  }
  const renamed = field('rename to ')
  const path = (renamed && unquote(renamed)) ?? side('+++ ') ?? side('--- ') ?? pathFromTitle(header[0]!.slice('diff --git '.length))

  let insertions = 0
  let deletions = 0
  for (const line of hunks.split('\n')) {
    if (line[0] === '+') insertions++
    else if (line[0] === '-') deletions++
  }
  return {
    path,
    patch: hunks.length > MAX_PATCH ? '' : hunks,
    status: renamed ? 'renamed' : field('new file mode ') ? 'added' : field('deleted file mode ') ? 'deleted' : 'modified',
    insertions,
    deletions,
  }
}

/** From "a/x b/x", for files without hunks. Both sides are equal, renames being handled elsewhere. */
function pathFromTitle(title: string): string {
  const half = title.slice(0, (title.length - 1) / 2)
  return unquote(half).slice(2)
}

/** Undoes git's C-style quoting of unusual paths. */
function unquote(path: string): string {
  if (!path.startsWith('"') || !path.endsWith('"')) return path
  const escapes: Record<string, string> = { n: '\n', t: '\t', r: '\r', b: '\b', f: '\f', v: '\v', a: '\x07' }
  const bytes: Buffer[] = []
  for (const [, octal, char, text] of path.slice(1, -1).matchAll(/\\([0-7]{3})|\\(.)|([^\\]+)/g)) {
    if (octal) bytes.push(Buffer.from([parseInt(octal, 8)]))
    else bytes.push(Buffer.from(char === undefined ? (text ?? '') : (escapes[char] ?? char)))
  }
  return Buffer.concat(bytes).toString('utf8')
}

export async function commitAll(cwd: string, message: string): Promise<void> {
  const prefix = await prefixOf(cwd)
  if (prefix === undefined) throw new GitError('This directory is not a git repository.')
  await git(cwd, ['add', '--all', '--', '.'], { write: true })
  // Below the top, leave alone what is staged elsewhere. At the top, a plain commit also concludes merges.
  const only = prefix === '' ? [] : ['--', '.']
  const staged = await tryGit(cwd, ['diff', '--cached', '--quiet', ...only])
  const merging = await tryGit(cwd, ['rev-parse', '--verify', '--quiet', 'MERGE_HEAD'])
  if (staged !== undefined && merging === undefined) throw new GitError('There is nothing to commit.')
  await git(cwd, ['commit', '--file=-', ...only], { write: true, input: message })
}

export interface NewWorktree {
  worktree: NonNullable<Unit['worktree']>
  /** Matches the city's place inside its repository. */
  cwd: string
}

export async function addWorktree(cityPath: string, path: string, branch: string): Promise<NewWorktree> {
  const prefix = await prefixOf(cityPath)
  if (prefix === undefined) throw new GitError('A separate worktree needs a git repository, and this project is not one.')
  const { head } = await baseOf(cityPath)
  if (!head) throw new GitError('A separate worktree needs at least one commit to start from.')
  const baseBranch = (await tryGit(cityPath, ['symbolic-ref', '--short', '--quiet', 'HEAD']))?.trim() || head
  await mkdir(dirname(path), { recursive: true })
  await git(cityPath, ['worktree', 'add', '-b', branch, path, head], { write: true })
  return { worktree: { path, branch, baseBranch }, cwd: resolve(path, prefix) }
}

/** Ignored files and directories that tools make again, among them where Claude Code keeps "always allow" answers. */
const REGENERABLE = new RegExp(`^(${[
  'node_modules', 'bower_components', 'vendor', 'Pods', 'dist', 'build', 'out', 'target', 'coverage', 'DerivedData', '\\.venv', 'venv', '__pycache__',
  '\\.(next|nuxt|output|svelte-kit|angular|astro|turbo|vite|parcel-cache|cache|nyc_output|gradle|dart_tool|tox|eggs)',
  '\\.(pytest|mypy|ruff)_cache', '\\.eslintcache', '\\.DS_Store', 'settings\\.local\\.json', '.+\\.(tsbuildinfo|pyc|egg-info)',
].join('|')})$`)

/**
 * Removes a worktree when nothing in it would be lost. Otherwise leaves it and says why.
 */
export async function retireWorktree(cityPath: string, worktree: NonNullable<Unit['worktree']>): Promise<{ removed: true } | { removed: false; why: string }> {
  const { path, branch } = worktree
  if (!(await lstat(path).catch(() => undefined))) {
    await git(cityPath, ['worktree', 'prune'], { write: true }).catch(() => {})
    return { removed: true }
  }
  try {
    const entries = (await git(path, ['status', '--porcelain', '-z', '--untracked-files=normal', '--ignored=matching'])).split('\0').filter(Boolean)
    if (entries.some((entry) => !entry.startsWith('!! '))) return { removed: false, why: 'it has uncommitted changes' }
    const [first, ...more] = entries.map((entry) => entry.slice(3)).filter((file) => !file.split('/').some((part) => REGENERABLE.test(part)))
    if (first) return { removed: false, why: `it has files that git ignores: ${first}${more.length > 0 ? ` and ${more.length} more` : ''}` }
    for (const tip of new Set(['HEAD', `refs/heads/${branch}`])) {
      const refs = await git(path, ['for-each-ref', `--contains=${await commitOf(path, tip)}`, '--format=%(refname)', 'refs/heads', 'refs/remotes'])
      const elsewhere = refs.split('\n').some((ref) => ref !== '' && !ref.endsWith(`/${branch}`))
      if (!elsewhere) return { removed: false, why: `its branch ${branch} has commits that are not merged` }
    }
    // Without --force git refuses if something changed since the check above.
    await git(cityPath, ['worktree', 'remove', path], { write: true })
  } catch (error) {
    return { removed: false, why: `git could not remove it (${error instanceof Error ? error.message : 'unknown reason'})` }
  }
  await git(cityPath, ['branch', '-D', branch], { write: true }).catch(() => {})
  return { removed: true }
}

const commitOf = async (cwd: string, ref: string): Promise<string> => (await git(cwd, ['rev-parse', '--verify', `${ref}^{commit}`])).trim()

/** Tracked and untracked files, without ignored ones. Undefined outside a repository. */
export async function listFiles(cwd: string): Promise<string[] | undefined> {
  const out = await tryGit(cwd, ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z', '--', '.'])
  return out?.split('\0').filter((path) => path !== '' && !path.endsWith('/'))
}

export async function countTracked(cwd: string): Promise<number | undefined> {
  const out = await tryGit(cwd, ['ls-files', '-z', '--', '.'])
  if (out === undefined) return undefined
  let files = 0
  for (let i = out.indexOf('\0'); i >= 0; i = out.indexOf('\0', i + 1)) files++
  return files
}

export const recentCommits = async (cwd: string, n: number): Promise<string[]> =>
  (await tryGit(cwd, ['log', `-${n}`, '--format=%h %s', '--', '.']))?.split('\n').filter(Boolean) ?? []
