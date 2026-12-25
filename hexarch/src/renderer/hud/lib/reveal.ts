import { reveal } from '@shared/util'

export interface TextPart {
  /** 'escape' spells out characters that would not be seen, 'gap' stands for a run of blank lines. */
  kind: 'plain' | 'escape' | 'gap'
  text: string
}

/** Three or more blank lines in a row, which would push what follows out of sight. */
const GAP = /(?<=^|\n)(?:[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]*\n){3,}/g

/** Splits a text so that what `reveal` spells out can be told from the same characters written by the agent. */
export function textParts(text: string, foldGaps = false): TextPart[] {
  const lines = text.replace(/\r\n/g, '\n')
  if (!foldGaps) return escapes(lines)
  const parts: TextPart[] = []
  let from = 0
  for (const match of lines.matchAll(GAP)) {
    const end = match.index + match[0].length
    // The break that ends the line before belongs to the run as well.
    const breaks = match[0].split('\n').length - 1 + (match.index > 0 ? 1 : 0)
    parts.push(...escapes(lines.slice(from, match.index)), { kind: 'gap', text: `⏎ × ${breaks}` })
    if (end < lines.length) parts.push({ kind: 'plain', text: '\n' })
    from = end
  }
  parts.push(...escapes(lines.slice(from)))
  return parts
}

function escapes(text: string): TextPart[] {
  if (text === '') return []
  if (reveal(text) === text) return [{ kind: 'plain', text }]
  const parts: TextPart[] = []
  for (const char of text) {
    const shown = reveal(char)
    const kind = shown === char ? 'plain' : 'escape'
    const last = parts.at(-1)
    if (last?.kind === kind) last.text += shown
    else parts.push({ kind, text: shown })
  }
  return parts
}
