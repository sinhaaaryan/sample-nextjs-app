/**
 * Reads an agent's closing message and decides whether it is waiting for an answer.
 *
 * Missing a question leaves an agent waiting unnoticed, so doubtful cases lean towards "asks"; but a
 * courtesy ("Let me know if you have any questions") on every report would make the distinction useless.
 */

/** Prose that may follow a question without burying it: "Shall I go ahead? I'd suggest the first option." */
const MAX_AFTERTHOUGHT = 320
const MAX_QUESTION = 220
/** Only the end of a message can be waiting for an answer. */
const TAIL = 6000

type Block = { kind: 'heading' | 'list' | 'prose'; lines: string[] }

/** Phrases that end nearly every message and expect nothing. */
const COURTESY: readonly RegExp[] = [
  /\b(anything|something) else\b/i,
  /\b(any|further|more|other) (questions?|concerns?|issues?|problems?|feedback|changes?|adjustments?|tweaks?)\b/i,
  /\bif (you|there's|there is|there are) (\w+ )?(run into|encounter|hit|notice|see|spot|find|have|need|anything)\b/i,
  /\bif (something|anything) (looks|seems|is|breaks|goes)\b/i,
  /\bhow can i (help|assist)\b/i,
  /\bhow (it|that|this) goes\b/i,
]

/** Statements that hand the decision to the user without a question mark. */
const HANDS_OVER: readonly RegExp[] = [
  /\b(let me know|tell me|advise|specify|indicate|say) (which|what|how|whether|when|where|who|your)\b/i,
  /\b(let me know|tell me|just say|say so) (if|when) (you('d| would)? (like|want|prefer|agree|approve|are (happy|ok|okay|fine|ready))|you're (happy|ok|okay|fine|ready)|that('s| is) (ok|okay|fine|right|correct)|i should|this (works|looks|sounds)|that (works|looks|sounds)|it's (ok|okay|fine))/i,
  /\bif (you'd|you would|you) (like|want|prefer|wish)\b.{0,60}\b(i|we)('ll| can| could| will|'d be happy)\b/i,
  /\b(i|we)('ll| can| could| will)\b.{0,160}\bif (you'd like|you would like|you like|you want|you prefer|you wish|that's useful|that would help|that helps)\b/i,
  /\b(i('m| am)|we('re| are)) (waiting|blocked|holding off|on hold|unable to (continue|proceed))\b/i,
  /\b(awaiting|waiting (for|on)|pending) your\b/i,
  /\bi('ll| will) (wait|hold off|pause|hold)\b/i,
  /\b(i|we)( will|'ll)? (still )?need (you|your|a decision|an answer|confirmation|approval|the go-ahead|access|credentials|more (information|details|context))\b/i,
  /^(please|kindly|could you|can you) (\w+ )?(confirm|choose|pick|decide|provide|share|send|paste|clarify|specify|advise|tell|let me know|approve|select|grant|add|set|supply|point me|answer|respond|reply)\b/i,
  /\b(your call|up to you|your (choice|decision))\b/i,
  /\b(say the word|give me the (word|go-ahead|green light)|once you (confirm|decide|approve|choose|answer|reply|pick|let me know))\b/i,
  /^(reply|respond|answer) (with|to)\b/i,
  /^(pick|choose) (one|an option|a|between|from|whichever)\b/i,
  /[([]\s*y(es)?\s*\/\s*no?\s*[)\]]/i,
]

/** A question the writer answers itself: "What changed?", "Why did it fail?" */
const RHETORICAL =
  /^(so |and |but )?(what|how|why|where)('s| is| was| were| did| does| do| has| have| changed| happened| happens| went| works)?\b(?!.*\b(you|your|should|shall|would|prefer|want)\b)/i

/** Marks a question as meant for the reader even with text after it. */
const DIRECTED =
  /\b(you|your|shall|should (i|we|it|this|these|the|that)|do we|can i|may i|could i|ok(ay)? (to|if|with)|want me|prefer|which|either|sound good|look (good|right)|go ahead|proceed)\b/i

/** Hides sentence marks that do not end a sentence, as in `money.js`, behind private characters. */
const MARKS = '.?!'
const mask = (text: string): string => text.replace(/[.?!]/g, (mark) => String.fromCharCode(0xe000 + MARKS.indexOf(mark)))
const unmask = (text: string): string => text.replace(/[\ue000-\ue002]/g, (hidden) => MARKS[hidden.charCodeAt(0) - 0xe000]!)

function stripNoise(text: string): string {
  const prose: string[] = []
  let fence: string | undefined
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    const mark = /^\s*(```|~~~)/.exec(line)?.[1]
    if (fence !== undefined) {
      if (mark === fence) fence = undefined
      continue
    }
    if (mark) {
      fence = mark
      continue
    }
    if (/^\s*>/.test(line) || /^\s*\|.*\|\s*$/.test(line) || /^\s*([-*_]\s*){3,}$/.test(line)) prose.push('')
    else prose.push(line)
  }
  return prose
    .join('\n')
    .slice(-TAIL)
    .replace(/!?\[([^\]\n]*)\]\([^)\n]*\)/g, '$1')
    .replace(/https?:\/\/\S+/g, 'link')
    .replace(/`([^`\n]*)`/g, (_, code: string) => mask(code))
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    // Quoted questions belong to whoever is quoted. One that fills a whole line is kept.
    .replace(/"[^"\n]*"/g, (quote, at: number, whole: string) =>
      at === 0 || whole[at - 1] === '\n' ? quote : mask(quote))
}

const isHeading = (line: string): boolean => /^#{1,6}\s/.test(line) || /^(\*\*|__)[^*_]+(\*\*|__):?$/.test(line)
const BULLET = /^\s*([-*•+]|\(?[0-9a-zA-Z][.)]|\(?\d{2}[.)])\s+/

function toBlocks(text: string): Block[] {
  const blocks: Block[] = []
  let gap = true
  for (const raw of text.split('\n')) {
    const line = raw.trimEnd()
    if (line.trim() === '') {
      gap = true
      continue
    }
    const last = blocks.at(-1)
    const kind: Block['kind'] = isHeading(line.trim())
      ? 'heading'
      : BULLET.test(line) || (last?.kind === 'list' && /^\s{2,}/.test(line))
        ? 'list'
        : 'prose'
    if (last && last.kind === kind && kind !== 'heading' && (!gap || kind === 'list')) last.lines.push(line.trim())
    else blocks.push({ kind, lines: [line.trim()] })
    gap = false
  }
  return blocks
}

const clean = (sentence: string): string =>
  sentence.replace(BULLET, '').replace(/^#{1,6}\s+/, '').replace(/\*\*|__/g, '').replace(/(^|\s)\*(?=\S)|\*(?=\s|$)/g, '$1').trim()

const sentencesOf = (line: string): string[] =>
  clean(line)
    .replace(/([.!?]['")\]]?)\s+(?=\S)|([。？！])/g, '$1$2\n')
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)

const endsWithQuestion = (sentence: string): boolean => /[?？]['")\]]?$/.test(sentence)
const isCourtesy = (sentence: string): boolean => COURTESY.some((pattern) => pattern.test(sentence))
const handsOver = (sentence: string): boolean => HANDS_OVER.some((pattern) => pattern.test(sentence)) && !isCourtesy(sentence)

/** The question or request the message ends on, or undefined when it simply reports. */
export function findAsk(message: string): string | undefined {
  const blocks = toBlocks(stripNoise(message))
  let after = 0
  let listsAfter = 0

  for (let b = blocks.length - 1; b >= 0; b--) {
    const block = blocks[b]!
    const heading = block.kind === 'heading'

    if (block.kind === 'list') {
      const items = block.lines.map(clean)
      const asking = items.filter((item) => endsWithQuestion(item) && !isCourtesy(item) && !RHETORICAL.test(item))
      // A closing list of questions, as under "Open questions". One question among many findings is not that.
      if (after <= MAX_AFTERTHOUGHT && asking.length > 0 && (asking.length * 2 >= items.length || endsWithQuestion(items.at(-1)!))) {
        return shorten(sentencesOf(asking[0]!).findLast(endsWithQuestion) ?? asking[0]!)
      }
      const demand = after === 0 ? items.slice(-1).find(handsOver) : undefined
      if (demand) return shorten(demand)
      listsAfter++
      if (listsAfter > 1) return undefined
      continue
    }

    const sentences = block.lines.flatMap(sentencesOf)
    for (let s = sentences.length - 1; s >= 0; s--) {
      const sentence = sentences[s]!
      if (after > MAX_AFTERTHOUGHT) return undefined
      if (endsWithQuestion(sentence)) {
        const last = after === 0 && listsAfter === 0
        const directed = DIRECTED.test(sentence) || (listsAfter > 0 && !RHETORICAL.test(sentence))
        if (!isCourtesy(sentence) && (last ? !heading || DIRECTED.test(sentence) : directed && !RHETORICAL.test(sentence))) {
          return shorten(sentence)
        }
      } else if (!heading && handsOver(sentence)) {
        return shorten(sentence)
      }
      if (!isCourtesy(sentence)) after += sentence.length
    }
  }
  return undefined
}

function shorten(sentence: string): string {
  const text = unmask(sentence).replace(/\s+/g, ' ').trim()
  return text.length <= MAX_QUESTION ? text : `${text.slice(0, MAX_QUESTION - 1).trimEnd()}…`
}
