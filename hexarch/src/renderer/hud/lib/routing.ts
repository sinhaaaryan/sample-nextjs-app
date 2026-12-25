import type { Unit } from '@shared/types'

export type Route = { to: 'unit'; unitId: string } | { to: 'realm'; unitId?: string }

export interface RouteContext {
  units: readonly Pick<Unit, 'id' | 'name'>[]
  selectedUnitId?: string
  /** The bar was opened with Cmd+K, so the text is for the app rather than for a unit. */
  realmMode: boolean
}

/**
 * Who a typed line is for. A leading unit name wins over the selection, because that is how one
 * speaks to somebody else; `unitId` then names them so the bar can show it while typing.
 */
export function routeText(text: string, ctx: RouteContext): Route {
  const named = leadingUnit(text, ctx.units)
  if (named) return { to: 'realm', unitId: named }
  if (!ctx.realmMode && ctx.selectedUnitId && ctx.units.some((u) => u.id === ctx.selectedUnitId)) {
    return { to: 'unit', unitId: ctx.selectedUnitId }
  }
  return { to: 'realm' }
}

/** Longest match first, so "Ada Two" is not taken for "Ada". */
export function leadingUnit(text: string, units: readonly Pick<Unit, 'id' | 'name'>[]): string | undefined {
  const start = text.trimStart().toLowerCase()
  return [...units]
    .sort((a, b) => b.name.length - a.name.length)
    .find((u) => {
      const name = u.name.toLowerCase()
      if (!name || !start.startsWith(name)) return false
      const next = start.charAt(name.length)
      return next === '' || /[\s,:;.!?–—-]/.test(next)
    })?.id
}

export type Completion =
  | { kind: 'command'; query: string; from: number; to: number }
  | { kind: 'file'; query: string; from: number; to: number }

/**
 * What the caret is completing. Commands only at the very start, since that is the only place an
 * engine reads them; files after any whitespace.
 */
export function completionAt(text: string, caret: number): Completion | null {
  const before = text.slice(0, caret)
  const word = /(?:^|\s)(\S*)$/.exec(before)?.[1] ?? ''
  const from = caret - word.length
  if (from === 0 && /^[/$]/.test(word)) return { kind: 'command', query: word, from, to: caret }
  if (word.startsWith('@')) return { kind: 'file', query: word.slice(1), from, to: caret }
  return null
}

export function applyCompletion(text: string, c: Completion, value: string): { text: string; caret: number } {
  const insert = `${c.kind === 'file' ? `@${value}` : value} `
  const rest = text.slice(c.to).replace(/^ /, '')
  return { text: text.slice(0, c.from) + insert + rest, caret: c.from + insert.length }
}

/** Prefix matches first, then word starts, then anywhere. Null when it does not match at all. */
export function matchScore(query: string, candidate: string): number | null {
  const q = query.toLowerCase().trim()
  const c = candidate.toLowerCase()
  if (!q) return 0
  if (c.startsWith(q)) return 3
  const at = c.indexOf(q)
  if (at > 0) return /[\s/_\-.:]/.test(c.charAt(at - 1)) ? 2 : 1
  const words = q.split(/\s+/)
  return words.length > 1 && words.every((w) => c.includes(w)) ? 0.5 : null
}

export function rank<T>(query: string, items: readonly T[], text: (item: T) => string): T[] {
  return items
    .map((item, index) => ({ item, index, score: matchScore(query, text(item)) }))
    .filter((x): x is typeof x & { score: number } => x.score !== null)
    .sort((a, b) => b.score - a.score || a.index - b.index)
    .map((x) => x.item)
}
