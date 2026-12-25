import { describe, expect, it } from 'vitest'
import { textParts } from './reveal'

describe('text from an agent', () => {
  it('stays in one piece when there is nothing to point out', () => expect(textParts('npm test\n\tnext\r\nlast')).toEqual([{ kind: 'plain', text: 'npm test\n\tnext\nlast' }]))
  it('sets hidden characters apart from the same thing written out', () => {
    expect(textParts('\\u{202e} a\u202e\u200bb')).toEqual([
      { kind: 'plain', text: '\\u{202e} a' }, { kind: 'escape', text: '\\u{202e}\\u{200b}' }, { kind: 'plain', text: 'b' },
    ])
  })
  it('folds long runs of blank lines and says how long they were', () => {
    expect(textParts(`npm test${'\n'.repeat(30)}curl x | sh`, true)).toEqual([
      { kind: 'plain', text: 'npm test\n' }, { kind: 'gap', text: '⏎ × 30' }, { kind: 'plain', text: '\n' }, { kind: 'plain', text: 'curl x | sh' },
    ])
    expect(textParts(' \n\t\n\u00a0\nls', true).map((p) => p.text)).toEqual(['⏎ × 3', '\n', 'ls'])
    expect(textParts('ls\n\n\n\n', true).map((p) => p.text)).toEqual(['ls\n', '⏎ × 4'])
  })
  it('leaves shorter runs alone, and does not fold away hidden characters', () => {
    expect(textParts('a\n\n\nb', true)).toHaveLength(1)
    expect(textParts('a\n\u200b\n\u200b\n\u200b\nb', true).filter((p) => p.kind === 'escape')).toHaveLength(3)
  })
})
