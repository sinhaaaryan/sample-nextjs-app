export const SQUAD_MAX = 12

/** Orders for a squad: one line each when the lines match the number of units, else the whole text for all. */
export function squadOrders(text: string, count: number): (string | undefined)[] {
  const whole = text.trim()
  if (!whole) return Array.from({ length: count }, () => undefined)
  const lines = whole.split('\n').map((l) => l.trim()).filter(Boolean)
  if (count > 1 && lines.length === count) return lines
  return Array.from({ length: count }, () => whole)
}

export function squadNote(text: string, count: number): string {
  if (count === 1) return ''
  if (!text.trim()) return `${count} units, waiting for orders.`
  const lines = text.split('\n').filter((l) => l.trim()).length
  return lines === count ? `Each of the ${count} units gets one line.` : `All ${count} units get the same order. Write ${count} lines to give each its own.`
}
