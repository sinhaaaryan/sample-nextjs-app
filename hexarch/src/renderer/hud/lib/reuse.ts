/**
 * Returns `next`, but with every part that is deeply equal to `prev` replaced by that old part.
 * Snapshots arrive as fresh copies several times a second; this lets React skip what did not change.
 */
export function reuse<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next
  if (Array.isArray(prev) && Array.isArray(next)) {
    // Match by id where there is one, so that inserting a row does not disturb the others.
    const byId = new Map(prev.filter(hasId).map((p) => [p.id, p]))
    let same = prev.length === next.length
    const out = next.map((value, i) => {
      const kept = reuse(hasId(value) ? byId.get(value.id) : prev[i], value)
      if (kept !== prev[i]) same = false
      return kept
    })
    return (same ? prev : out) as T
  }
  if (isRecord(prev) && isRecord(next)) {
    const keys = Object.keys(next)
    let same = keys.length === Object.keys(prev).length
    const out: Record<string, unknown> = {}
    for (const key of keys) {
      out[key] = reuse(prev[key], next[key])
      if (out[key] !== prev[key] || !(key in prev)) same = false
    }
    return (same ? prev : out) as T
  }
  return next
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)
const hasId = (v: unknown): v is { id: string } => isRecord(v) && typeof v.id === 'string'
