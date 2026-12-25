export type DeepPartial<T> = T extends object ? { [K in keyof T]?: DeepPartial<T[K]> } : T

/** First line, shortened to `max` characters on a word boundary where possible. Ends in "…" whenever something was left out. */
export function excerpt(text: string, max = 80): string {
  const [first = '', ...more] = text.trim().split(/\r\n|[\n\r\u2028\u2029]/)
  const line = first.trim()
  if (line.length <= max && more.length === 0) return line
  if (line.length < max) return line.endsWith('…') ? line : `${line}…`
  const cut = line.slice(0, max - 1)
  const space = cut.lastIndexOf(' ')
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`
}

/**
 * Characters that change how the text around them looks without being seen: controls, direction overrides,
 * zero-width ones and letters drawn blank. Anything the user is asked to approve goes through this, so that
 * what they read is what will run.
 */
const UNSEEN = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u00ad\u061c\u115f\u1160\u200b-\u200f\u2028-\u202e\u2060-\u2069\u2800\u3164\ufeff\uffa0]|[\u{e0000}-\u{e007f}]/gu

export const reveal = (text: string): string =>
  text.replace(/\r\n/g, '\n').replace(UNSEEN, (char) => `\\u{${char.codePointAt(0)!.toString(16)}}`)
