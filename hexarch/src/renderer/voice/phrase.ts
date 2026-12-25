export interface Word {
  /** Lower case, without surrounding punctuation. Never empty and never contains a space. */
  norm: string
  start: number
  end: number
  /** Punctuation between this word and the next one, which is where a speaker paused. */
  pause: boolean
}

/**
 * An utterance as words for matching, still tied to the original characters, so whatever is passed on
 * to an agent is passed on exactly as it was said or typed.
 */
export class Phrase {
  readonly norm: string

  private constructor(
    readonly raw: string,
    readonly words: readonly Word[],
    /** Where this phrase's text begins and ends in `raw`. */
    private readonly begin: number,
    private readonly finish: number,
  ) {
    this.norm = words.map((word) => word.norm).join(' ')
  }

  static of(raw: string): Phrase {
    const words: Word[] = []
    for (const match of raw.matchAll(/[^\s,;:!?—–…]+/gu)) {
      const token = match[0].replaceAll('’', "'")
      const lead = /^[^\p{L}\p{N}]*/u.exec(token)![0].length
      const core = token.slice(lead).replace(/[^\p{L}\p{N}]+$/u, '')
      if (!core) continue
      const previous = words.at(-1)
      const start = match.index + lead
      if (previous) previous.pause = isPause(raw.slice(previous.end, start))
      words.push({ norm: core.toLowerCase(), start, end: start + core.length, pause: false })
    }
    const last = words.at(-1)
    if (last) last.pause = isPause(raw.slice(last.end))
    return new Phrase(raw, words, 0, raw.length)
  }

  get length(): number {
    return this.words.length
  }

  /** Everything after the first `count` words. */
  after(count: number): Phrase {
    const previous = this.words[count - 1]
    return new Phrase(this.raw, this.words.slice(count), previous ? previous.end : this.begin, this.finish)
  }

  /** The first `count` words. */
  first(count: number): Phrase {
    const last = this.words[count - 1]
    return new Phrase(this.raw, this.words.slice(0, count), this.begin, count >= this.length ? this.finish : last ? last.end : this.begin)
  }

  /** Matches from the start, on whole words; the pattern may end in a space. `rest` is what follows. */
  match(pattern: RegExp): { groups: (string | undefined)[]; rest: Phrase; count: number } | undefined {
    const found = new RegExp(`^(?:${pattern.source})(?:(?= |$)|(?<=^| ))`, pattern.flags).exec(this.norm)
    if (!found) return undefined
    const count = found[0].split(' ').filter(Boolean).length
    return { groups: found.slice(1), rest: this.after(count), count }
  }

  /** Whether the pattern accounts for every word. */
  is(pattern: RegExp): boolean {
    return new RegExp(`^(?:${pattern.source})$`, pattern.flags).test(this.norm)
  }

  /** The original characters, minus the separators that joined it to what came before. */
  get text(): string {
    return this.raw.slice(this.begin, this.finish).replace(/^[\s,;:.!?—–…]+/u, '').trimEnd()
  }
}

const isPause = (between: string): boolean => /[,;:.!?—–…\n]/.test(between)

const SMALL = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten', 'eleven', 'twelve',
  'thirteen', 'fourteen', 'fifteen', 'sixteen', 'seventeen', 'eighteen', 'nineteen']
const TENS = ['', '', 'twenty', 'thirty', 'forty', 'fifty', 'sixty', 'seventy', 'eighty', 'ninety']

/** "ten", "10", "twenty five", "a" -> a number. */
export function toNumber(text: string): number | undefined {
  if (/^\d+(\.\d+)?$/.test(text)) return Number(text)
  if (text === 'a' || text === 'an') return 1
  if (/^(a )?couple( of)?$/.test(text)) return 2
  const [first = '', second, ...more] = text.split(/[ -]/)
  if (more.length > 0) return undefined
  const small = SMALL.indexOf(first)
  if (small >= 0) return second === undefined ? small : undefined
  const tens = TENS.indexOf(first)
  if (tens < 2) return undefined
  if (second === undefined) return tens * 10
  const units = SMALL.indexOf(second)
  return units >= 1 && units <= 9 ? tens * 10 + units : undefined
}

/** For use inside a larger pattern. */
export const NUMBER = `\\d+(?:\\.\\d+)?|a couple of|a|an|(?:${TENS.slice(2).join('|')})(?:[ -](?:${SMALL.slice(1, 10).join('|')}))?|${SMALL.slice(1).toReversed().join('|')}`
