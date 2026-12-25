export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T

/** First line, shortened to `max` characters on a word boundary where possible. */
export function excerpt(text: string, max = 80): string {
  const line = text.trim().split('\n', 1)[0]?.trim() ?? ''
  if (line.length <= max) return line
  const cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}
