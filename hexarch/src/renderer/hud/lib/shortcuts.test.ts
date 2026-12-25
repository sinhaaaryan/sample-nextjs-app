import { describe, expect, it } from 'vitest'
import { backLevel, confirms, isControl, isTyping, shortcutFor, type KeyContext } from './shortcuts'

const ctx = (over: Partial<KeyContext> = {}): KeyContext => ({ typing: false, onControl: false, modal: false, card: false, ...over })
const element = (tagName: string, type?: string, role: string | null = null) => ({ tagName, type, getAttribute: () => role })

describe('shortcuts', () => {
  it('Space talks from an empty field, and types in any other', () => {
    const field = (over: Partial<KeyContext>) => shortcutFor({ key: ' ' }, ctx({ typing: true, onControl: true, ...over }))
    expect(field({ empty: true })).toBe('talk')
    expect(field({ empty: false })).toBeNull()
    expect(field({ empty: true, modal: true })).toBeNull()
    expect(shortcutFor({ key: '1' }, ctx({ typing: true, empty: true, card: true }))).toBeNull()
  })
  it('never fire while typing, apart from Esc, Cmd+K and F6', () => {
    const typing = ctx({ typing: true, onControl: true, card: true })
    for (const key of ['n', 'N', 'u', 'f', 'l', ',', '/', '?', '0', '1', 's', 'r', 'd', 'c', ' ', 'Tab', 'Enter']) expect(shortcutFor({ key }, typing), key).toBeNull()
    expect(shortcutFor({ key: 'Enter', shiftKey: true }, typing)).toBeNull()
    expect(shortcutFor({ key: 'Escape' }, typing)).toBe('back')
    expect(shortcutFor({ key: 'k', metaKey: true }, typing)).toBe('palette')
    expect(shortcutFor({ key: 'F6' }, typing)).toBe('next-region')
  })
  it('leave Enter, Space and Tab to a focused control', () => {
    const on = ctx({ onControl: true, card: true })
    expect(shortcutFor({ key: 'Enter' }, on)).toBeNull()
    expect(shortcutFor({ key: ' ' }, on)).toBeNull()
    expect(shortcutFor({ key: 'Tab' }, on)).toBeNull()
    expect(shortcutFor({ key: '2' }, on)).toEqual({ pick: 2 })
  })
  it('answer the card only while there is one and nothing covers it', () => {
    expect(shortcutFor({ key: '1' }, ctx())).toBeNull()
    expect(shortcutFor({ key: '1' }, ctx({ card: true }))).toEqual({ pick: 1 })
    expect(shortcutFor({ key: '1' }, ctx({ card: true, modal: true }))).toBeNull()
    expect(shortcutFor({ key: 'Enter' }, ctx({ modal: true }))).toBeNull()
  })
  it('ignore held keys, input methods and other modifiers', () => {
    expect(shortcutFor({ key: 'Enter', repeat: true }, ctx())).toBeNull()
    expect(shortcutFor({ key: '1', repeat: true }, ctx({ card: true }))).toBeNull()
    expect(shortcutFor({ key: ' ', repeat: true }, ctx())).toBeNull()
    expect(shortcutFor({ key: 'n', isComposing: true }, ctx())).toBeNull()
    expect(shortcutFor({ key: 'l', metaKey: true }, ctx())).toBeNull()
  })
  it('cover the walk', () => {
    expect(shortcutFor({ key: 'Tab' }, ctx())).toBe('next-loop')
    expect(shortcutFor({ key: 'Enter' }, ctx())).toBe('press-turn')
    expect(shortcutFor({ key: 'Enter', shiftKey: true }, ctx())).toBe('end-turn')
    expect(shortcutFor({ key: ' ' }, ctx())).toBe('talk')
  })
})

it('goes back one level at a time, innermost first', () => {
  expect(backLevel({ card: true, dialog: true, selection: true })).toBe('dialog')
  expect(backLevel({ card: true, selection: true })).toBe('card')
  expect(backLevel({ voice: true, typing: true })).toBe('voice')
  expect(backLevel({})).toBeUndefined()
})

it('knows which keys confirm something, as opposed to typing', () => {
  expect(confirms({ key: 'Enter' }, element('INPUT'))).toBe(true)
  expect(confirms({ key: 'Enter', shiftKey: true }, element('TEXTAREA'))).toBe(false)
  expect(confirms({ key: 'Enter', isComposing: true }, element('INPUT'))).toBe(false)
  expect(confirms({ key: ' ' }, element('BUTTON'))).toBe(true)
  expect(confirms({ key: ' ' }, element('INPUT'))).toBe(false)
})

it('tells text fields from other controls', () => {
  expect(isTyping(element('TEXTAREA'))).toBe(true)
  expect(isTyping(element('INPUT', 'password'))).toBe(true)
  expect(isTyping(element('INPUT', 'checkbox'))).toBe(false)
  expect(isControl(element('INPUT', 'checkbox'))).toBe(true)
  expect(isControl(element('DIV', undefined, 'option'))).toBe(true)
  expect(isControl(element('ARTICLE'))).toBe(false)
  expect(isTyping(null)).toBe(false)
})
