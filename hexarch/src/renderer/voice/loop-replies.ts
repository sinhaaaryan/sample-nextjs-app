import type { Loop, PendingRequest, Question, RequestOption } from '@shared/types'
import { similarity, squash } from './names'
import { NUMBER, type Phrase, toNumber } from './phrase'

/* ---------------------------------------------------------- approvals */

const YES = "yes|yeah|yep|yup|approve|approved|approves|approving|aprove|aproved|a prove|a-prove|allow|allowed|accept|accepted|permit|permitted|go ahead|goahead|do it|do that|go for it|proceed|green light"
/** Says nothing on its own, or too little to approve with, and does not get in the way of a yes. */
const YES_FILLER =
  "please|thanks|thank you|ok|okay|sure|fine|great|sounds good|looks good|lgtm|it|that|this|that one|this one|once|just once|just this once|this once|this time|for now|" +
  'the request|this request|that request|the command|that command|this command|the edit|that edit|the change|that change|the plan|that plan|this plan|and|to that|to it|to this|that\'s fine|you can|you may|with it|with that|run it|definitely|absolutely|of course'
const APPROVAL = new RegExp(`(?:(?:${YES_FILLER}) )*(?:${YES})(?: (?:${YES}|${YES_FILLER}))*`)
/** Made of nothing but words of assent and refusal, yet neither a plain yes nor a plain no: "yeah no", "no, wait, yes". */
const MIXED = new RegExp(`(?:(?:${YES}|${YES_FILLER}|no|nope|not|don't|do not|never|deny|reject|wait|actually|right|i|we|all|to all|next|them|that's|it's|is|hold on|stop|maybe) )*(?:${YES})(?: (?:${YES}|${YES_FILLER}|no|not|wait|actually|right|all|to all|next|them|hold on|stop|maybe))*`)
const ALWAYS = /(?:(?:yes|yeah|ok|okay|please|just|and) )*(?:always|(?:approve|allow|accept|permit)(?: (?:it|this|that|them))? (?:always|forever|every time|from now on|for the session|for this session|everything|all|all of them)|don't ask(?: me)? again)(?: (?:approve|allow|accept|permit|it|this|that|yes|and|please|everything|don't ask(?: me)? again))*/

export type Verdict =
  | { kind: 'approve' }
  | { kind: 'deny'; reason?: string }
  /** Sounds like an approval of some sort, but not one to act on. `hint` says what to say instead. */
  | { kind: 'doubtful'; hint: string; /** A yes followed by something else to do. */ more?: true }

/**
 * Whether the utterance is a yes or a no and essentially nothing else. "Approve the login copy with
 * marketing" is neither: it is an order that happens to begin with "approve".
 */
export function verdict(phrase: Phrase): Verdict | undefined {
  if (phrase.length === 0) return undefined
  if (phrase.is(ALWAYS)) {
    return { kind: 'doubtful', hint: 'Voice can only allow this once. Say "approve" for that, or pick the lasting option on the card.' }
  }
  if (phrase.is(APPROVAL)) return { kind: 'approve' }
  const denial = readDenial(phrase)
  if (denial?.kind === 'deny' && !denial.reason) return denial
  if (phrase.is(MIXED)) return { kind: 'doubtful', hint: 'I am not sure whether that was a yes. Say just "approve" or "no".' }
  if (denial) return denial
  if (phrase.is(/(?:ok|okay|sure|fine|alright|all right|sounds good|looks good|lgtm|i guess|maybe|perhaps|probably)(?: (?:ok|okay|sure|fine|then|so))*/)) {
    return { kind: 'doubtful', hint: 'Say "approve" or "yes" to allow it, or "no" with a reason.' }
  }
  const yes = phrase.match(/(?:yes|yeah|yep|yup|approved?|go ahead|sure|ok|okay)(?: (?:but|only|if|unless|except|wait|no|hold)\b.*)?/)
  const leading = yes && (yes.rest.length === 0 || phrase.words[yes.count - 1]!.pause)
  if (leading) return { kind: 'doubtful', hint: 'That was more than a yes. Say just "approve", or "no" with what to do instead.', more: true }
  // "Improve." and "A proof." are what Whisper makes of a mumbled "approve".
  if ((phrase.length === 1 || (phrase.length === 2 && phrase.words[0]!.norm.length <= 2)) && similarity(squash(phrase.norm), 'approve') >= 0.5) return { kind: 'doubtful', hint: 'Did you mean "approve"? Say it again to be sure.' }
  return undefined
}

function readDenial(phrase: Phrase, repeated = false): Verdict | undefined {
  const plain = phrase.match(/(?:no|nope|nah|no no|no way|no thanks|no thank you|deny|denied|reject|rejected|refuse|refused|decline|declined|disallow|absolutely not|certainly not|(?:please )?(?:don't|do not)(?: (?:do|allow|approve|run|accept)(?: (?:it|that|this))?)?|stop it)(?: (?:it|that|this|that one|the request|the command|the plan|please|thanks))*/)
  if (!plain) return undefined
  if (plain.rest.length === 0) return { kind: 'deny' }
  const again = readDenial(plain.rest, true)
  if (again && phrase.words[plain.count - 1]!.pause) return again
  // Without a pause, "no" and "deny" are usually the first word of an order: "deny access to guests".
  const linked = plain.rest.match(/because|since|as|cause/)
  if (linked && linked.rest.length > 0) return { kind: 'deny', reason: linked.rest.text }
  const paused = phrase.words[plain.count - 1]!.pause
  const instead = /^no(?:pe)?$/.test(phrase.first(plain.count).norm) && plain.rest.match(/use|do|don't|it's|its|that's|that is|this is|we|you|i|please|try|keep|leave|instead|not/)
  if (!paused && !instead) return undefined
  // "Don't, …" and "Do not: …" with a pause are too odd to read as an answer.
  if (!repeated && /^(?:don't|do not)$/.test(phrase.first(plain.count).norm)) return undefined
  return { kind: 'deny', reason: plain.rest.text }
}

/** The one-time allow option. Undefined when it is not clear which one a plain yes means. */
export function allowOnce(request: Extract<PendingRequest, { options: RequestOption[] }>): RequestOption | undefined {
  const allowing = request.options.filter((option) => option.role === 'allow')
  if (allowing.length === 1 && request.kind === 'permission') return allowing[0]
  // A plan's options also decide how freely the unit works afterwards. A plain yes gets the careful one.
  const careful = request.options.filter((option) => (option.role === 'allow' || option.role === 'other') && /\bask/i.test(option.label))
  if (careful.length === 1) return careful[0]
  return allowing.length === 1 ? allowing[0] : undefined
}

/** A plain no: not "always block", and not "deny and stop". */
export function denyOnce(request: Extract<PendingRequest, { options: RequestOption[] }>): RequestOption | undefined {
  const denying = request.options.filter((option) => option.role === 'deny')
  return denying.find((option) => !/\b(?:always|stop|never|block)\b/i.test(option.label)) ?? (denying.length === 1 ? denying[0] : undefined)
}

/* ---------------------------------------------------------- questions */

const ORDINALS = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth', 'seventh', 'eighth']
const LEAD = /(?:(?:let's|let us|i'd|i would|i'll|please|just|um|uh|ok|okay|yes|go|say|pick|choose|select|take|use|answer|with|for|do|want|like|to|the answer is|answer is|make it|it's|the) )*/

type Choice = { label: string }

/** Which options were named, by number, position or text. Empty when it was none of them. */
export function pickOptions<T extends Choice>(phrase: Phrase, options: readonly T[], multiple: boolean): T[] {
  const whole = matchText(phrase.norm, options)
  if (whole) return [whole]
  const text = phrase.norm.replace(new RegExp(`^${LEAD.source}`), '').replace(/ (?:please|thanks|then|instead)$/, '')
  if (!text) return []
  const one = pickOne(text, options)
  if (one) return [one]
  if (!multiple) return []
  const parts = text.replace(/\b(?:options?|numbers?)\b/g, ' ').split(/ (?:and|plus) | +/).filter((part) => part && part !== 'and')
  const picked = parts.map((part) => pickOne(part, options))
  if (picked.length > 0 && picked.every((option) => option !== undefined)) return [...new Set(picked)]
  const named = text.split(/ (?:and|plus) /).map((part) => pickOne(part, options))
  return named.length > 1 && named.every((option) => option !== undefined) ? [...new Set(named)] : []
}

function pickOne<T extends Choice>(text: string, options: readonly T[]): T | undefined {
  const byText = matchText(text, options)
  if (byText) return byText
  const number = /^(?:option |number |choice |answer )?(?:number )?(\S+)$/.exec(text)?.[1]
  if (number) {
    const named = /^(?:option|number|choice|answer) /.test(text)
    // Whisper writes "option to" and "option for" for two and four.
    const heard = named ? ({ to: 'two', too: 'two', for: 'four', won: 'one' }[number] ?? number) : number
    const index = toNumber(heard)
    if (index !== undefined && heard !== 'a' && heard !== 'an') return options[index - 1]
    if ((named || number.length === 1) && /^[a-h]$/.test(number)) return options[number.charCodeAt(0) - 97]
  }
  const ordinal = /^(\w+)(?: (?:one|option|choice|answer))?$/.exec(text)?.[1]
  if (ordinal === 'last') return options.at(-1)
  if (ordinal && ORDINALS.includes(ordinal)) return options[ORDINALS.indexOf(ordinal)]
  return undefined
}

function matchText<T extends Choice>(text: string, options: readonly T[]): T | undefined {
  const heard = squash(text)
  if (!heard) return undefined
  const labels = options.map((option) => ({ option, label: squash(option.label.replace(/\((?:recommended|default)\)/i, '')) }))
  const exact = labels.filter(({ label }) => label === heard)
  if (exact.length > 0) return exact.length === 1 ? exact[0]!.option : undefined
  // Part of a label is enough when only one has it: "Postgres" for "Use Postgres (pg)".
  const words = text.split(' ').map(squash).filter(Boolean)
  if (heard.length >= 3) {
    const partial = options.filter((option) => {
      const parts = option.label.split(/[^\p{L}\p{N}]+/u).map(squash)
      return words.every((word) => parts.includes(word))
    })
    if (partial.length === 1) return partial[0]
    if (partial.length > 1) return undefined
  }
  if (heard.length < 4) return undefined
  const close = labels.map(({ option, label }) => ({ option, score: similarity(label, heard) })).filter(({ score }) => score >= 0.8).sort((a, b) => b.score - a.score)
  return close.length === 1 || (close[0] && close[0].score - close[1]!.score > 0.1) ? close[0]?.option : undefined
}

export function answerable(request: Extract<PendingRequest, { kind: 'question' }>): Question | undefined {
  const [question, ...more] = request.questions
  return question && more.length === 0 && !question.secret ? question : undefined
}

/* ------------------------------------------------------------- snooze */

export type Delay = { minutes: number } | 'next-turn' | 'tomorrow'

const LATER = /(?:please )?(?:(?:maybe |do (?:it|this|that) |ask me(?: again)? |remind me(?: again)? |not now |snooze (?:it |this |that |until )?)?later(?: on)?|not now|not yet|snooze(?: (?:it|this|that))?|ask me again|remind me)(?: please)?/
const TIME = new RegExp(`(?:(?:snooze|snoozed|snoo[sz]e?|later|not now|postpone|delay)(?: (?:it|this|that))?|(?:remind|ask|tell) me(?: again)?)?(?: ?(?:for|in|by))? ?(?:(half an hour|half hour|an hour and a half)|(${NUMBER})[ -](minutes?|mins?|hours?|hrs?))(?: from now)?(?: please)?`)
const NEXT_TURN = /(?:(?:snooze|later|not now|postpone|remind me|ask me(?: again)?)(?: (?:it|this|that))?(?: (?:until|till|to|for|in))? ?(?:the )?)?next turn(?: please)?/
const TOMORROW = /(?:(?:snooze|remind me|ask me(?: again)?|not now|later)(?: (?:it|this|that))?(?: (?:until|till))? )?tomorrow(?: morning)?/

export function readDelay(phrase: Phrase): Delay | undefined {
  if (phrase.is(LATER) || phrase.is(NEXT_TURN)) return 'next-turn'
  if (phrase.is(TOMORROW)) return 'tomorrow'
  if (!phrase.is(TIME)) return undefined
  const [, fixed, amount, unit] = new RegExp(`^(?:${TIME.source})$`).exec(phrase.norm)!
  if (fixed) return { minutes: fixed.startsWith('half') ? 30 : 90 }
  const count = toNumber(amount!)
  return count === undefined || count <= 0 ? undefined : { minutes: count * (unit!.startsWith('h') ? 60 : 1) }
}

/* --------------------------------------------------------------- done */

const DONE = /(?:(?:ok|okay|yes|yep|great|good|cool|thanks|right) )*(?:done|i'm done|got it|gotit|god it|got that|gotcha|understood|noted|i've read it|mark (?:it|this|that)?(?: as)? ?(?:done|read)|mark as (?:done|read)|that's done|it's done|seen it|seen|acknowledged|close (?:it|this|that|the loop|this loop)|all good)(?: (?:thanks|thank you|with (?:it|this|that)|next))*/

export const isDone = (phrase: Phrase): boolean => phrase.is(DONE)

/** Kinds that close without an answer. */
export const needsNoAnswer = (loop: Loop): boolean => !loop.requestId && !['permission', 'question', 'plan', 'form'].includes(loop.kind)
