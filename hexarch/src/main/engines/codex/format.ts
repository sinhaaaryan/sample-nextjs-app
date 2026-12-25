import { isAbsolute, relative } from 'node:path'
import type { FileDiff } from '@shared/types'
import type { FileUpdateChange, RequestedPermissions, SpecialPath, TurnError } from './protocol'

const OUTPUT_LIMIT = 60_000

/** Keeps the start and the end, which is where commands say what they do and how it went. */
export function clip(output: string, limit = OUTPUT_LIMIT): string {
  if (output.length <= limit) return output
  const half = Math.floor(limit / 2)
  return `${output.slice(0, half)}\n… ${output.length - 2 * half} characters left out …\n${output.slice(-half)}`
}

/**
 * `/bin/zsh -lc 'npm test'` -> `npm test`. Anything else is returned unchanged, also a shell from another place:
 * an agent could have put it there, so the user has to see it.
 */
export function unwrapShell(command: string): string {
  const wrapped = /^(?:\/usr)?\/bin\/(?:ba|z|da|fi)?sh -l?i?c ([\s\S]+)$/.exec(command)
  return (wrapped?.[1] && unquoteOne(wrapped[1])) || command
}

/** Undoes shell quoting if the text is exactly one word. */
function unquoteOne(text: string): string | undefined {
  let out = ''
  let quote = ''
  for (let i = 0; i < text.length; i++) {
    const char = text[i] as string
    if (quote === "'") {
      if (char === "'") quote = ''
      else out += char
    } else if (char === '\\' && (!quote || '"\\$`'.includes(text[i + 1] ?? ''))) {
      out += text[++i] ?? ''
    } else if (quote) {
      if (char === quote) quote = ''
      else out += char
    } else if (char === "'" || char === '"') quote = char
    else if (/\s/.test(char)) return undefined
    else out += char
  }
  return quote ? undefined : out
}

export function quoteWords(words: string[]): string {
  return words.map((word) => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", `'\\''`)}'`)).join(' ')
}

export function displayPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path
  const inside = relative(cwd, path)
  return inside && !inside.startsWith('..') && !isAbsolute(inside) ? inside : path
}

export function toFileDiff(change: FileUpdateChange, cwd: string): FileDiff {
  const moved = change.kind.move_path
  const whole = change.kind.type === 'add' || change.kind.type === 'delete'
  const patch = whole ? wholeFile(change) : change.diff.replace(/\n+Moved to: [^\n]*$/, '\n')
  const lines = patch.split('\n')
  return {
    path: displayPath(moved || change.path, cwd),
    patch,
    status: change.kind.type === 'add' ? 'added' : change.kind.type === 'delete' ? 'deleted' : moved ? 'renamed' : 'modified',
    insertions: lines.filter((line) => line.startsWith('+')).length,
    deletions: lines.filter((line) => line.startsWith('-')).length,
  }
}

/** Codex sends the bare content of added and deleted files. */
function wholeFile({ kind, diff }: FileUpdateChange): string {
  if (!diff) return ''
  const lines = diff.replace(/\n$/, '').split('\n')
  const [header, sign] = kind.type === 'add' ? [`@@ -0,0 +1,${lines.length} @@`, '+'] : [`@@ -1,${lines.length} +0,0 @@`, '-']
  return [header, ...lines.map((line) => sign + line), ''].join('\n')
}

export function describePermissions({ network, fileSystem }: RequestedPermissions): string {
  const parts: string[] = []
  if (network?.enabled) parts.push('use the network')
  const byAccess = new Map<string, string[]>()
  const add = (access: string, what: string) => byAccess.set(access, [...(byAccess.get(access) ?? []), what])
  if (fileSystem?.entries) {
    for (const { path, access } of fileSystem.entries) add(access, path.path ?? path.pattern ?? describePlace(path.value))
  } else {
    for (const path of fileSystem?.read ?? []) add('read', path)
    for (const path of fileSystem?.write ?? []) add('write', path)
  }
  for (const [access, paths] of byAccess) parts.push(`${access === 'write' ? 'write to' : access} ${paths.join(', ')}`)
  return parts.join(' and ')
}

function describePlace({ kind, path, subpath }: SpecialPath = { kind: 'unknown' }): string {
  if (kind === 'root') return 'every file on this computer'
  return [path ?? kind.replaceAll('_', ' '), subpath].filter(Boolean).join('/')
}

export function describeTurnError(error: TurnError | null | undefined): string {
  const message = plainMessage(error?.message) || 'Codex reported an error without saying what went wrong.'
  if (isUnauthorized(error)) return `${message}\nSign in to Codex again, for example with \`codex login\`.`
  return error?.additionalDetails ? `${message}\n${error.additionalDetails}` : message
}

function isUnauthorized(error: TurnError | null | undefined): boolean {
  const info = error?.codexErrorInfo
  if (!info || typeof info === 'string') return info === 'unauthorized'
  return Object.values(info).some((detail) => (detail as { httpStatusCode?: number } | null)?.httpStatusCode === 401)
}

/** Providers' errors are passed through as raw JSON bodies. */
function plainMessage(message: string | undefined): string {
  if (!message?.startsWith('{')) return message ?? ''
  try {
    const body = JSON.parse(message) as { error?: { message?: string }; message?: string }
    return body.error?.message ?? body.message ?? message
  } catch {
    return message
  }
}
