export type Shortcut =
  | 'next-loop' | 'previous-loop' | 'press-turn' | 'end-turn' | 'back' | 'overview' | 'ledger' | 'settings' | 'new-unit'
  | 'focus-command' | 'palette' | 'shortcuts' | 'talk' | 'snooze' | 'reply' | 'conversation' | 'details' | 'next-region' | 'frame-all'
  | { pick: number }

export interface KeyInput {
  key: string
  code?: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  repeat?: boolean
  isComposing?: boolean
}

export interface KeyContext {
  /** The focus is in something that takes text. */
  typing: boolean
  /** That something is still empty, where a space would mean nothing. */
  empty?: boolean
  /** The focus is on a button, link or other control that has its own use for Enter, Space and Tab. */
  onControl: boolean
  /** A panel or dialog is open and keeps the focus. */
  modal: boolean
  /** A loop card is showing. */
  card: boolean
}

/**
 * Turns a key press into an action, or null to leave it to the browser. Plain keys never act while
 * typing, except that Space talks from a field with nothing in it; keys that a focused control or dialog needs for itself stay with it.
 */
export function shortcutFor(e: KeyInput, ctx: KeyContext): Shortcut | null {
  if (e.isComposing) return null
  const mod = e.metaKey || e.ctrlKey
  if (mod && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') return 'palette'
  if (e.key === 'Escape') return 'back'
  if (e.key === 'F6' && !ctx.modal) return 'next-region'
  if (mod || e.altKey) return null
  if (ctx.typing) return e.key === ' ' && ctx.empty && !ctx.modal && !e.repeat ? 'talk' : null

  if (e.key === ' ') return ctx.onControl || e.repeat ? null : 'talk'
  if (e.repeat) return null

  switch (e.key) {
    case 'Tab': return ctx.onControl || ctx.modal || e.shiftKey ? null : 'next-loop'
    case 'Enter':
      if (ctx.modal) return null
      if (e.shiftKey) return 'end-turn'
      return ctx.onControl ? null : 'press-turn'
    case 'n': return 'next-loop'
    case 'N': return 'previous-loop'
    case 'u': return 'new-unit'
    case 'f': return 'overview'
    case 'l': return 'ledger'
    case ',': return 'settings'
    case '/': return 'focus-command'
    case '?': return 'shortcuts'
    case '0': return ctx.modal ? null : 'frame-all'
  }
  if (ctx.modal) return null
  if (e.key === 'c') return 'conversation'
  if (!ctx.card) return null
  if (/^[1-9]$/.test(e.key)) return { pick: Number(e.key) }
  if (e.key === 's') return 'snooze'
  if (e.key === 'r') return 'reply'
  if (e.key === 'd') return 'details'
  return null
}

/** One level of "back". The first entry that is open is the one Esc closes. */
export const BACK_ORDER = ['voice', 'popup', 'typing', 'dialog', 'panel', 'snooze', 'card', 'clear', 'dock', 'selection'] as const
export type BackLevel = (typeof BACK_ORDER)[number]

export const backLevel = (open: Partial<Record<BackLevel, boolean>>): BackLevel | undefined =>
  BACK_ORDER.find((level) => open[level])

const TEXT_INPUTS = new Set(['text', 'search', 'url', 'email', 'password', 'number', 'tel', 'date', 'datetime-local', 'time'])

interface ElementLike {
  tagName: string
  type?: string
  isContentEditable?: boolean
  getAttribute(name: string): string | null
}

export function isTyping(el: ElementLike | null): boolean {
  if (!el) return false
  if (el.isContentEditable || el.tagName === 'TEXTAREA') return true
  return el.tagName === 'INPUT' && TEXT_INPUTS.has(el.type ?? 'text')
}

export const isEmpty = (el: ElementLike & { value?: unknown }): boolean => el.value === ''

export function isControl(el: ElementLike | null): boolean {
  if (!el) return false
  if (['BUTTON', 'A', 'SELECT', 'INPUT', 'TEXTAREA', 'SUMMARY'].includes(el.tagName)) return true
  const role = el.getAttribute('role')
  return role === 'button' || role === 'option' || role === 'menuitem' || role === 'tab' || role === 'listbox'
}

/** Whether a key presses a button or sends a form, rather than typing something. */
export function confirms(e: KeyInput, el: ElementLike): boolean {
  if (e.isComposing) return false
  if (e.key === 'Enter') return !(e.shiftKey && el.tagName === 'TEXTAREA')
  return e.key === ' ' && el.tagName === 'BUTTON'
}
