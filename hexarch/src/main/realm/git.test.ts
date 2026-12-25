import { existsSync, mkdirSync, renameSync, rmSync, symlinkSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { addWorktree, commitAll, countTracked, diff, listFiles, retireWorktree, review, survey } from './git'
import { cleanUp, git, temporaryDir, temporaryRepo, write } from './test-realm'

afterEach(cleanUp)

describe('survey', () => {
  it('counts tracked, staged and untracked changes', async () => {
    const dir = temporaryRepo({ 'a.txt': '1\n2\n3\n', 'b.txt': 'x\n', '.gitignore': 'ignored\n' })
    expect(await survey(dir)).toMatchObject({ git: { branch: 'main', ahead: 0, behind: 0, changedFiles: 0, insertions: 0, deletions: 0 }, files: [] })
    write(dir, { 'a.txt': '1\n2\nthree\nfour\n', 'new dir/ä file.txt': 'one\ntwo', ignored: 'x' })
    rmSync(join(dir, 'b.txt'))
    git(dir, 'add', 'b.txt')
    const found = (await survey(dir))!
    expect(found.git).toMatchObject({ changedFiles: 3, insertions: 4, deletions: 2 })
    expect(found.files.sort()).toEqual(['a.txt', 'b.txt', 'new dir/ä file.txt'])
    const before = found.fingerprint
    expect((await survey(dir))!.fingerprint).toBe(before)
    write(dir, { 'new dir/ä file.txt': 'one\ntwo\nthree' })
    expect((await survey(dir))!.fingerprint).not.toBe(before)
  })

  it('knows ahead and behind', async () => {
    const origin = temporaryRepo()
    const clone = join(temporaryDir(), 'clone')
    git(origin, 'clone', '--quiet', origin, clone)
    write(origin, { x: '1' })
    git(origin, 'add', '-A')
    git(origin, 'commit', '-qm', 'theirs')
    git(clone, 'commit', '-qm', 'ours', '--allow-empty')
    git(clone, 'fetch', '--quiet')
    expect((await survey(clone))!.git).toMatchObject({ ahead: 1, behind: 1 })
  })

  it('works outside git, without commits, detached and in a subdirectory', async () => {
    const outside = temporaryDir()
    expect(await survey(outside)).toBeUndefined()
    expect(await diff(outside)).toEqual([])
    expect(await survey(join(outside, 'missing'))).toBeUndefined()

    git(outside, 'init', '--quiet', '--initial-branch=trunk')
    write(outside, { 'one.txt': 'a\nb\n' })
    git(outside, 'add', '-A')
    expect((await survey(outside))!.git).toMatchObject({ branch: 'trunk', changedFiles: 1, insertions: 2 })
    expect(await diff(outside)).toMatchObject([{ path: 'one.txt', status: 'added', insertions: 2 }])

    const repo = temporaryRepo({ 'pkg/app/a.txt': '1\n', 'top.txt': '1\n' })
    git(repo, 'checkout', '--quiet', '--detach')
    write(repo, { 'pkg/app/a.txt': '2\n', 'pkg/app/new.txt': 'n\n', 'top.txt': '2\n' })
    const app = join(repo, 'pkg/app')
    const found = (await survey(app))!
    expect(found.files.sort()).toEqual(['a.txt', 'new.txt'])
    expect(found.git).toMatchObject({ changedFiles: 2, insertions: 2, deletions: 1 })
    expect(found.git.branch).toMatch(/^[0-9a-f]{7}$/)
    expect((await diff(app)).map((d) => d.path)).toEqual(['a.txt', 'new.txt'])
    expect(await countTracked(app)).toBe(1)
    await commitAll(app, 'only the app')
    expect(git(repo, 'status', '--porcelain').trim()).toBe('M top.txt')
  })
})

describe('diff', () => {
  it('covers every kind of change, whatever the names and the user configuration', async () => {
    const dir = temporaryRepo({
      'edit me.txt': 'a\nb\nc\n', 'gone.txt': 'bye\n', 'old.txt': 'same\n'.repeat(20), 'bin.dat': Buffer.from([0, 1, 2]), 'sql.sql': '-- one\n++ two\n', 'empty-later': 'x',
    })
    git(dir, 'config', 'diff.noprefix', 'true')
    git(dir, 'config', 'diff.external', 'false')
    write(dir, {
      'edit me.txt': 'a\nB\nc\n', 'bin.dat': Buffer.from([0, 9]), 'sql.sql': '-- three\n', 'quote"tab\there.txt': 'q\n', 'no-newline.txt': 'end', 'empty.txt': '',
      'blob.bin': Buffer.from([0, 0]), 'empty-later': '',
    })
    rmSync(join(dir, 'gone.txt'))
    renameSync(join(dir, 'old.txt'), join(dir, 'moved ü.txt'))
    symlinkSync('nowhere', join(dir, 'link'))
    git(dir, 'add', 'moved ü.txt', 'old.txt')
    const diffs = Object.fromEntries((await diff(dir)).map((d) => [d.path, d]))
    expect(Object.keys(diffs).sort()).toEqual(
      ['bin.dat', 'blob.bin', 'edit me.txt', 'empty-later', 'empty.txt', 'gone.txt', 'link', 'moved ü.txt', 'no-newline.txt', 'quote"tab\there.txt', 'sql.sql'].sort(),
    )
    expect(diffs['edit me.txt']).toEqual({ path: 'edit me.txt', status: 'modified', insertions: 1, deletions: 1, patch: '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n' })
    expect(diffs['gone.txt']).toMatchObject({ status: 'deleted', deletions: 1 })
    expect(diffs['moved ü.txt']).toMatchObject({ status: 'renamed', insertions: 0 })
    expect(diffs['bin.dat']).toMatchObject({ status: 'modified', patch: '' })
    expect(diffs['sql.sql']).toMatchObject({ insertions: 1, deletions: 2 })
    expect(diffs['no-newline.txt']!.patch).toBe('@@ -0,0 +1 @@\n+end\n\\ No newline at end of file\n')
    expect(diffs['quote"tab\there.txt']).toMatchObject({ status: 'added', insertions: 1 })
    expect(diffs.link!.patch).toContain('+nowhere')
  })
})

describe('review', () => {
  it('names a state that changes with every change, even one that git counts the same', async () => {
    const dir = temporaryRepo({ 'a.txt': 'a\n' })
    write(dir, { 'a.txt': 'b\n' })
    const first = await review(dir)
    expect(first.files).toMatchObject([{ path: 'a.txt' }])
    expect(await review(dir)).toEqual(first)
    write(dir, { 'a.txt': 'c\n' })
    expect((await review(dir)).state).not.toBe(first.state)
    expect(await review(temporaryDir())).toEqual({ files: [], state: '' })
  })
})

describe('commitAll', () => {
  it('commits everything with a message of any shape, and says when there is nothing', async () => {
    const dir = temporaryRepo()
    await expect(commitAll(dir, 'x')).rejects.toThrow('nothing to commit')
    write(dir, { 'n.txt': 'n', 'readme.md': 'changed\n' })
    await commitAll(dir, '--amend $(touch pwned)\n\nBody "quoted"')
    expect(git(dir, 'log', '-1', '--format=%B').trim()).toBe('--amend $(touch pwned)\n\nBody "quoted"')
    expect(git(dir, 'rev-list', '--count', 'HEAD').trim()).toBe('2')
    expect((await survey(dir))!.files).toEqual([])
    await expect(commitAll(temporaryDir(), 'x')).rejects.toThrow('not a git repository')
  })
})

describe('worktrees', () => {
  const setUp = async () => {
    const repo = temporaryRepo({ 'pkg/a.txt': '1\n' })
    const path = join(temporaryDir(), 'trees', 'ada-1')
    const made = await addWorktree(repo, path, 'hexarch/ada-1')
    return { repo, path, made }
  }

  it('are made on their own branch, at the matching subdirectory', async () => {
    const { repo, path, made } = await setUp()
    expect(made).toEqual({ worktree: { path, branch: 'hexarch/ada-1', baseBranch: 'main' }, cwd: path })
    expect((await survey(path))!.git.branch).toBe('hexarch/ada-1')
    const sub = await addWorktree(join(repo, 'pkg'), `${path}-sub`, 'hexarch/ada-2')
    expect(sub.cwd).toBe(join(`${path}-sub`, 'pkg'))
  })

  it('are removed with their branch when nothing would be lost', async () => {
    const { repo, path, made } = await setUp()
    expect(await retireWorktree(repo, made.worktree)).toEqual({ removed: true })
    expect(existsSync(path)).toBe(false)
    expect(git(repo, 'branch', '--list', 'hexarch/*').trim()).toBe('')
  })

  it('are kept while dirty or unmerged, and removed once merged', async () => {
    const { repo, path, made } = await setUp()
    write(path, { 'b.txt': 'new' })
    expect(await retireWorktree(repo, made.worktree)).toMatchObject({ removed: false, why: expect.stringContaining('uncommitted') })
    await commitAll(path, 'work')
    expect(await retireWorktree(repo, made.worktree)).toMatchObject({ removed: false, why: expect.stringContaining('not merged') })
    expect(existsSync(join(path, 'b.txt'))).toBe(true)
    git(repo, 'merge', '--quiet', 'hexarch/ada-1')
    expect(await retireWorktree(repo, made.worktree)).toEqual({ removed: true })
  })

  it('are kept for ignored files, unless those can be made again', async () => {
    const ignore = { '.gitignore': 'node_modules/\nsettings.local.json\ndist\n*.pyc\n.env\n*.sqlite\n' }
    const repo = temporaryRepo(ignore)
    const { worktree } = await addWorktree(repo, join(temporaryDir(), 'ada'), 'hexarch/ada-1')
    write(worktree.path, { 'node_modules/x/.env': '', 'pkg/dist/a.js': '', 'pkg/__pycache__/a.pyc': '', '.claude/settings.local.json': '{}', '.env': 'SECRET=1', 'db/dev.sqlite': 'data' })
    expect(await retireWorktree(repo, worktree)).toEqual({ removed: false, why: 'it has files that git ignores: .env and 1 more' })
    for (const file of ['.env', 'db/dev.sqlite']) rmSync(join(worktree.path, file))
    expect(await retireWorktree(repo, worktree)).toEqual({ removed: true })
  })

  it('are kept when commits sit on a detached HEAD', async () => {
    const { repo, path, made } = await setUp()
    git(path, 'checkout', '--quiet', '--detach')
    git(path, 'commit', '-qm', 'loose', '--allow-empty')
    expect(await retireWorktree(repo, made.worktree)).toMatchObject({ removed: false })
  })

  it('count as removed when somebody deleted them, and need a repository with a commit', async () => {
    const { repo, path, made } = await setUp()
    rmSync(path, { recursive: true })
    expect(await retireWorktree(repo, made.worktree)).toEqual({ removed: true })
    const plain = temporaryDir()
    await expect(addWorktree(plain, `${path}-x`, 'b')).rejects.toThrow('needs a git repository')
    git(plain, 'init', '--quiet')
    await expect(addWorktree(plain, `${path}-x`, 'b')).rejects.toThrow('at least one commit')
  })
})

it('lists files without ignored ones', async () => {
  const dir = temporaryRepo({ 'a.ts': '', '.gitignore': 'node_modules\n' })
  mkdirSync(join(dir, 'node_modules'))
  write(dir, { 'node_modules/x.js': '', 'src/b.ts': '' })
  expect((await listFiles(dir))!.sort()).toEqual(['.gitignore', 'a.ts', 'src/b.ts'])
  expect(await listFiles(temporaryDir())).toBeUndefined()
})
