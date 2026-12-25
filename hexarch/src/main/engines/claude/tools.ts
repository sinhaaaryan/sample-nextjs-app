import { isAbsolute, relative } from 'node:path'
import type { FileDiff, ToolKind } from '@shared/types'
import { excerpt, reveal } from '@shared/util'
import { diffTexts, fromHunks, type Hunk } from '../files'

export type ToolInput = Record<string, unknown>

const KINDS: Record<string, ToolKind> = {
  Bash: 'command', PowerShell: 'command', Monitor: 'command',
  Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Read: 'read',
  Grep: 'search', Glob: 'search', LSP: 'search', ToolSearch: 'search',
  WebFetch: 'web', WebSearch: 'web',
  Agent: 'agent', Task: 'agent', Workflow: 'agent', SendMessage: 'agent',
  ListMcpResourcesTool: 'mcp', ReadMcpResourceTool: 'mcp',
}

/** Bookkeeping the app shows elsewhere (the todo list) or that means nothing to the user. */
const HOUSEKEEPING = new Set(['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet', 'ToolSearch', 'EnterPlanMode'])

export const isHousekeeping = (name: string): boolean => HOUSEKEEPING.has(name)
const isAgentTool = (name: string): boolean => name === 'Agent' || name === 'Task'

export function toolKind(name: string): ToolKind {
  return KINDS[name] ?? (name.startsWith('mcp__') ? 'mcp' : 'other')
}

/** `mcp__server__tool` in parts; undefined for built-in tools. */
export function mcpToolName(name: string): { server: string; tool: string } | undefined {
  const match = /^mcp__(.+?)__(.+)$/.exec(name)
  return match ? { server: match[1]!, tool: match[2]! } : undefined
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' && value !== '' ? value : undefined
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Relative to the project where possible, because that is how people read paths. */
export function displayPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path
  const rel = relative(cwd, path)
  return rel === '' ? '.' : rel.startsWith('..') ? path : rel
}

export const filePath = (input: ToolInput): string | undefined => str(input.file_path) ?? str(input.notebook_path) ?? str(input.path)

/** One line saying what the call acts on: the command, the file, the query. */
export function toolTitle(name: string, input: ToolInput, cwd: string): string {
  const path = filePath(input)
  switch (name) {
    case 'Bash':
    case 'PowerShell':
    case 'Monitor':
      return excerpt(reveal(str(input.command) ?? str(input.description) ?? name), 200)
    case 'Edit':
    case 'MultiEdit':
    case 'Write':
    case 'NotebookEdit':
    case 'Read':
      return path ? displayPath(path, cwd) : name
    case 'Grep':
    case 'Glob': {
      const pattern = str(input.pattern) ?? name
      return path ? `${pattern} in ${displayPath(path, cwd)}` : pattern
    }
    case 'WebFetch':
      return str(input.url) ?? name
    case 'WebSearch':
    case 'ToolSearch':
      return str(input.query) ?? name
    case 'Agent':
    case 'Task':
      return str(input.description) ?? excerpt(str(input.prompt) ?? name, 120)
    case 'Skill':
      return [str(input.skill), str(input.args)].filter(Boolean).join(' ') || name
    case 'AskUserQuestion': {
      const first = Array.isArray(input.questions) ? input.questions[0] : undefined
      return (isRecord(first) && str(first.question)) || 'Question'
    }
  }
  const mcp = mcpToolName(name)
  if (mcp) return `${mcp.server}: ${mcp.tool}`
  const detail = str(input.description) ?? str(input.name) ?? str(input.query) ?? str(input.command) ?? path
  return detail ? `${name}: ${excerpt(detail, 120)}` : name
}

/** Short present-tense line for the unit's activity. */
export function toolActivity(name: string, input: ToolInput, cwd: string): string {
  const title = excerpt(toolTitle(name, input, cwd), 80)
  switch (toolKind(name)) {
    case 'command': return `Running ${title}`
    case 'edit': return `${name === 'Write' ? 'Writing' : 'Editing'} ${title}`
    case 'read': return `Reading ${title}`
    case 'search': return `Searching for ${title}`
    case 'web': return `${name === 'WebSearch' ? 'Searching the web for' : 'Fetching'} ${title}`
    case 'agent': return `Delegating: ${title}`
    case 'mcp': return `Using ${title}`
    case 'other': return name === 'Skill' ? `Using skill ${title}` : name === 'AskUserQuestion' ? 'Asking a question' : `Using ${title}`
  }
}

/* ---------------------------------------------------------------- diffs */

interface Replacement { old: string; new: string; all: boolean }

function replacements(name: string, input: ToolInput): Replacement[] {
  const edits = name === 'MultiEdit' && Array.isArray(input.edits) ? input.edits.filter(isRecord) : name === 'Edit' ? [input] : []
  return edits.map((edit) => ({
    old: typeof edit.old_string === 'string' ? edit.old_string : '',
    new: typeof edit.new_string === 'string' ? edit.new_string : '',
    all: edit.replace_all === true,
  }))
}

/** The source of one cell of a notebook. An id like `cell-3` counts cells, for notebooks that do not name them. */
function cellSource(notebook: string, id: string | undefined): string | undefined {
  try {
    const { cells } = JSON.parse(notebook) as { cells: { id?: string; source: string | string[] }[] }
    const cell = cells.find((candidate) => candidate.id === id) ?? cells[Number(/^cell-(\d+)$/.exec(id ?? '')?.[1])]
    return cell && [cell.source].flat().join('')
  } catch {
    return undefined
  }
}

/**
 * What an edit would do to a file. `current` is its content now, null when there is no file, and undefined
 * when it is unknown (reading history, or too large): the diff then covers just what the tool was given.
 */
export function proposedDiffs(name: string, input: ToolInput, cwd: string, current: string | null | undefined): FileDiff[] | undefined {
  const path = filePath(input)
  if (!path) return undefined
  const shown = displayPath(path, cwd)

  if (name === 'Write') {
    if (typeof input.content !== 'string') return undefined
    return [diffTexts(shown, current === undefined ? '' : current, input.content)]
  }
  if (name === 'NotebookEdit') {
    const before = input.edit_mode === 'insert' ? undefined : cellSource(current ?? '', str(input.cell_id))
    return [diffTexts(shown, before ?? '', input.edit_mode === 'delete' ? '' : (str(input.new_source) ?? ''))]
  }

  const edits = replacements(name, input)
  if (edits.length === 0) return undefined
  if (current !== undefined) {
    let text = current ?? ''
    let applied = true
    for (const edit of edits) {
      if (edit.old === '' && text === '') text = edit.new
      else if (edit.old === '' || !text.includes(edit.old)) { applied = false; break }
      else text = edit.all ? text.replaceAll(edit.old, () => edit.new) : text.replace(edit.old, () => edit.new)
    }
    if (applied) return [diffTexts(shown, current, text)]
  }
  const separate = edits.map((edit) => diffTexts(shown, edit.old, edit.new))
  return [{
    path: shown,
    status: 'modified',
    patch: separate.map((d) => d.patch).join('\n'),
    insertions: separate.reduce((sum, d) => sum + d.insertions, 0),
    deletions: separate.reduce((sum, d) => sum + d.deletions, 0),
  }]
}

function isHunk(value: unknown): value is Hunk {
  return isRecord(value) && Array.isArray(value.lines) && typeof value.oldStart === 'number'
}

/** The change a finished Edit or Write really made, from the tool's structured output. */
export function appliedDiffs(output: unknown, cwd: string): FileDiff[] | undefined {
  if (!isRecord(output) || typeof output.filePath !== 'string' || !Array.isArray(output.structuredPatch)) return undefined
  const path = displayPath(output.filePath, cwd)
  const hunks = output.structuredPatch.filter(isHunk)
  if (output.type === 'create' && hunks.length === 0 && typeof output.content === 'string') return [diffTexts(path, null, output.content)]
  return [fromHunks(path, hunks, output.type === 'create' ? 'added' : 'modified')]
}

/* ------------------------------------------------------------- warnings */

/** What approving a call means beyond the command or the diff that is shown for it. `hidden` says why the file's contents are not. */
export function toolWarnings(name: string, input: ToolInput, cwd: string, disk: { text?: string | null; hidden?: string; target?: string } = {}): string[] {
  const path = filePath(input)
  const file = path && displayPath(path, cwd)
  const out: string[] = []
  if (disk.target) out.push(`${file} leads through a link to ${disk.target}.`)
  if (name === 'Write' && disk.hidden) out.push(`Replaces ${file}; ${disk.hidden}.`)
  if ((name === 'Edit' || name === 'MultiEdit') && disk.hidden && replacements(name, input).some((edit) => edit.all)) {
    out.push(`Replaces every occurrence in ${file}, not only the one shown; ${disk.hidden}.`)
  }
  if (name === 'NotebookEdit') {
    const cell = str(input.cell_id)
    if (input.edit_mode === 'insert') out.push(`Inserts a ${str(input.cell_type) ?? 'new'} cell ${cell ? `after cell ${cell}` : 'at the beginning'}.`)
    else {
      const known = cellSource(disk.text ?? '', cell) !== undefined
      out.push(`${input.edit_mode === 'delete' ? 'Deletes' : 'Replaces'} cell ${cell ?? '(not named)'}${known ? '' : '; what is in it now cannot be shown'}.`)
    }
  }
  if (toolKind(name) === 'command') {
    if (input.dangerouslyDisableSandbox === true) out.push('Runs outside the sandbox.')
    if (input.run_in_background === true || name === 'Monitor') out.push('Keeps running in the background.')
    if (Array.isArray(input.allowed_domains) && input.allowed_domains.length > 0) out.push(`Asks to connect to ${input.allowed_domains.join(', ')}.`)
  }
  return out
}

/* --------------------------------------------------------------- output */

const MAX_OUTPUT = 30_000
const MAX_INPUT_STRING = 20_000

/** Keeps both ends: the start says what ran, the end usually says how it went. */
export function clip(text: string, max = MAX_OUTPUT): string {
  if (text.length <= max) return text
  const half = Math.floor(max / 2)
  return `${text.slice(0, half)}\n… ${text.length - half * 2} characters left out …\n${text.slice(-half)}`
}

/** Tool inputs are stored and sent to the window, so a very long string in one is shortened. */
export function clipInput(input: unknown): unknown {
  if (typeof input === 'string') return clip(input, MAX_INPUT_STRING)
  if (Array.isArray(input)) return input.map(clipInput)
  if (isRecord(input)) return Object.fromEntries(Object.entries(input).map(([key, value]) => [key, clipInput(value)]))
  return input
}

/** Text of a message's or tool result's content, whichever form it comes in. */
export function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => {
      if (!isRecord(block)) return ''
      if (block.type === 'text') return str(block.text) ?? ''
      if (block.type === 'image') return '[image]'
      if (block.type === 'document') return '[document]'
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

/** What to show for a finished call: the tool's own output, without the notes Claude Code adds for the model. */
export function toolOutput(name: string, content: unknown, structured: unknown): { text: string; exitCode?: number } {
  const plain = contentText(content)
  if (isAgentTool(name)) {
    if (isRecord(structured) && structured.status === 'completed') return { text: clip(contentText(structured.content)) }
    if (isRecord(structured) && structured.status === 'async_launched') return { text: 'Running in the background.' }
    const report = /The report follows:\n([\s\S]*?)(?:\nagentId: |$)/.exec(plain)
    if (report) return { text: clip(report[1]!.replace(/^ {2}/gm, '')) }
    if (plain.startsWith('Async agent launched')) return { text: 'Running in the background.' }
  }
  if (toolKind(name) === 'command') {
    const exit = /^Exit code (\d+)\n?/.exec(plain)
    if (exit) return { text: clip(plain.slice(exit[0].length)), exitCode: Number(exit[1]) }
    if (isRecord(structured) && typeof structured.stdout === 'string') {
      const text = [structured.stdout, str(structured.stderr)].filter(Boolean).join('\n')
      if (structured.backgroundTaskId) return { text: clip(text || 'Running in the background.') }
      return { text: clip(text), exitCode: structured.interrupted ? undefined : 0 }
    }
  }
  if (isRecord(structured) && structured.detachedToolCall === true) return { text: 'Still running; the result follows later.' }
  return { text: clip(plain) }
}
