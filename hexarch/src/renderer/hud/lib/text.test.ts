import { describe, expect, it } from 'vitest'
import { parsePatch } from './diff'
import { safeHref, splitBlocks } from './markdown'
import { reuse } from './reuse'
import { squadOrders } from './squad'

describe('markdown', () => {
  it('splits at blank lines but keeps code and lists whole', () => {
    expect(splitBlocks('one\n\ntwo')).toHaveLength(2)
    expect(splitBlocks('```\na\n\nb\n```')).toHaveLength(1)
    expect(splitBlocks('- a\n\n- b\n\n  more')).toHaveLength(1)
  })
  it('loses nothing when split', () => {
    const text = '# T\n\npara\n\n~~~js\n```\n\n~~~\n\n1. x\n\nend'
    expect(splitBlocks(text).join('\n')).toBe(text)
  })
  it('opens only web links', () => {
    expect(safeHref('https://a.dev')).toBe('https://a.dev')
    for (const bad of ['javascript:alert(1)', 'file:///etc/passwd', '/etc/hosts', undefined]) expect(safeHref(bad)).toBeUndefined()
  })
})

it('numbers diff lines on both sides', () => {
  const patch = '--- a/x\n+++ b/x\n@@ -4,3 +4,3 @@ fn()\n same\n--- old\n+++ new\n\\ No newline at end of file\n'
  expect(parsePatch(patch)).toEqual([
    { kind: 'hunk', text: 'fn()' },
    { kind: 'same', text: 'same', old: 4, new: 4 },
    { kind: 'del', text: '-- old', old: 5 },
    { kind: 'add', text: '++ new', new: 5 },
  ])
})

it('takes Windows line ends for what they are', () => expect(parsePatch('@@ -1 +1 @@\r\n-a\r\n+b\r\n').map((l) => l.text)).toEqual(['', 'a', 'b']))

it('keeps the parts of a snapshot that did not change', () => {
  const old = { units: [{ id: 'a', n: 1 }, { id: 'b', n: 1 }], turn: { number: 1 } }
  const next = reuse(old, { units: [{ id: 'c', n: 0 }, { id: 'a', n: 1 }, { id: 'b', n: 2 }], turn: { number: 1 } })
  expect(next.turn).toBe(old.turn)
  expect(next.units[1]).toBe(old.units[0])
  expect(next.units[2]).toEqual({ id: 'b', n: 2 })
  expect(reuse(old, structuredClone(old))).toBe(old)
})

it('gives a squad one line each when the lines match', () => {
  expect(squadOrders('a\nb', 2)).toEqual(['a', 'b'])
  expect(squadOrders('a\nb', 3)).toEqual(['a\nb', 'a\nb', 'a\nb'])
  expect(squadOrders(' ', 2)).toEqual([undefined, undefined])
})
