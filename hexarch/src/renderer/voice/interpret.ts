import type { CommandOf, RealmCommand } from '@shared/commands'
import type { City, Loop, PendingRequest, RealmSnapshot, Unit } from '@shared/types'
import { excerpt } from '@shared/util'
import { briefing, count, describeCity, describeUnit, ENGINE_NAMES, list, loopOwner, pressing, sentence, spending, whatNeedsYou, whoIs, type Activity } from './answers'
import { allowOnce, answerable, denyOnce, isDone, needsNoAnswer, pickOptions, readDelay, verdict } from './loop-replies'
import { matchCity, matchName, type NameMatch, type Position } from './names'
import { NUMBER, Phrase, toNumber } from './phrase'
import { CLAUDE, CODEX, readSettings, type Settings } from './settings-phrases'
import type { Intent, InterpretContext, UiAction } from './types'

/**
 * Turns an utterance into something to do. Rules are tried from specific to general, and a rule has to
 * account for the whole utterance (or everything up to the words it passes on), so an order that
 * merely begins like a command stays an order.
 */
export function interpret(text: string, context: InterpretContext): Intent {
  return new Interpreter(text, context).run()
}

type OrderOptions = { whenBusy?: 'steer' | 'queue' }

const GREETING = /(?:(?:hey|hi|hello|um+|uh+|er+|okay|ok|so|and|please|alright|now) )*(?:hey|hi|hello|um+|uh+|er+|okay|ok|so|alright|please|now)/
const STOP = /(?:please )?(?:stop|halt|interrupt|abort|freeze|pause|hold on|hold it|stand down|stop working|stop now|stop it|stop that|stop right there|stop what (?:you're|you are) doing|cancel that|stop everything|cancel)(?: (?:please|now|right now|immediately|working|everything|that|what (?:you're|you are) doing))*/
const WHEN_DONE = /(?:(?:and |then )?(?:when|once|after|as soon as) (?:you're|you are|your|you|she's|he's|they're|it's|that's|this is|that is|everything is|you've|you have)(?: all)? ?(?:done|finished|finish|through|free|ready|complete)(?: (?:with )?(?:that|this|it))?(?! with)|after (?:that|this)|afterwards|when (?:that's|that is) (?:done|finished))/
const QUEUE = /(?:queue(?: up)?|add to (?:your|the|her|his|their) queue|next up|next|then)/
const EVERYONE = /(?:everyone|everybody|every one|all (?:of )?(?:the |my |our )?(?:units|agents|troops|workers)|all of you|every (?:unit|agent)|all hands|you all|both of you)/
const WITHIN = /(?:who (?:is|are) )?(?:in|at|on|from|inside|working (?:in|on))/

class Interpreter {
  private readonly phrase: Phrase
  private readonly snapshot: RealmSnapshot
  private readonly units: Unit[]
  private readonly cities: City[]
  private readonly selected: Unit | undefined
  private readonly focused: Loop | undefined

  constructor(private readonly heard: string, context: InterpretContext) {
    this.phrase = Phrase.of(heard.trim())
    this.snapshot = context.snapshot
    this.units = context.snapshot.units
    this.cities = context.snapshot.cities
    this.selected = this.units.find((unit) => unit.id === context.selectedUnitId)
    this.focused = this.snapshot.loops.find((loop) => loop.id === context.focusedLoopId && loop.state !== 'closed')
  }

  run(): Intent {
    if (this.phrase.length === 0) return this.unclear('I did not catch anything.')
    const whole = this.read(this.phrase)
    if (whole) return whole
    const greeting = this.phrase.match(GREETING)
    if (greeting && greeting.rest.length > 0) {
      const rest = this.read(greeting.rest)
      if (rest) return rest
    }
    return this.fallback()
  }

  private read(phrase: Phrase): Intent | undefined {
    return (
      this.turn(phrase) ??
      this.namedReply(phrase) ??
      this.focusedReply(phrase) ??
      this.navigation(phrase) ??
      this.question(phrase) ??
      this.backlog(phrase) ??
      this.recruit(phrase) ??
      this.stop(phrase) ??
      this.settingsFor(phrase) ??
      this.commit(phrase) ??
      this.manage(phrase) ??
      this.snoozeUnit(phrase) ??
      this.addressed(phrase) ??
      this.looseReply(phrase)
    )
  }

  /** Anything not understood as something else goes to the selected unit as it was said. */
  private fallback(): Intent {
    const { phrase, focused } = this
    if (phrase.length === 1 && focused?.requestId) {
      return this.unclear(`I heard "${phrase.text}". ${loopOwner(focused, this.snapshot)} is waiting for an answer: ${focused.kind === 'question' ? 'name an option' : 'say "approve" or "no"'}, or "later".`)
    }
    if (!this.selected) return this.unclear('No unit is selected. Start with a name, for example "Ada, run the tests".')
    const queued = this.queued(phrase, [this.selected])
    if (queued) return queued
    const request = this.requestOf(focused)
    if (request?.kind === 'question' && focused?.unitId === this.selected.id) {
      const question = answerable(request)
      if (question?.allowText) return this.answerQuestion(this.selected, request, { [question.id]: this.heard.trim() }, this.heard.trim())
    }
    return this.order([this.selected], this.heard.trim())
  }

  /* ---------------------------------------------------------- results */

  private unclear(say: string): Intent {
    return { type: 'unclear', heard: this.heard, say }
  }

  private answer(say: string): Intent {
    return { type: 'answer', say }
  }

  private commands(commands: RealmCommand[], say: string): Intent {
    return { type: 'commands', commands, say }
  }

  private ui(action: UiAction, say: string): Intent {
    return { type: 'ui', action, say }
  }

  private order(units: Unit[], text: string, { whenBusy = 'steer' }: OrderOptions = {}): Intent {
    if (!text) return this.unclear(`What should ${list(units.map((unit) => unit.name))} do?`)
    const names = this.namesOf(units)
    const lead = whenBusy === 'queue' ? `When ${names} ${units.length === 1 ? 'is' : 'are'} done` : `Tell ${names}`
    return this.commands(
      units.map((unit) => ({ type: 'unit.order', unitId: unit.id, text, via: 'text', whenBusy })),
      `${lead}: ${excerpt(text.replace(/\s+/g, ' '), 200)}`,
    )
  }

  private namesOf(units: Unit[]): string {
    if (units.length > 4) return units.length === this.units.length ? `all ${units.length} units` : count(units.length, 'unit')
    return list(units.map((unit) => unit.name))
  }

  private confusion(match: Exclude<NameMatch<Unit | City>, { kind: 'found' }>): Intent {
    return match.kind === 'ambiguous'
      ? this.unclear(`"${match.heard}" could be ${list(match.items.map((item) => item.name), 'or')}. Say which one.`)
      : this.unclear(`I heard "${match.heard}". Did you mean ${match.item.name}?`)
  }

  /* ------------------------------------------------------------- turn */

  private turn(phrase: Phrase): Intent | undefined {
    const end = /(?:please )?(?:force )?(?:end|finish|and|in|end of)(?: (?:the|this|my))? (?:turn|tern)(?: (?:now|please))?/
    if (phrase.is(new RegExp(`${end.source} (?:anyway|anyways|any way)(?: please)?|(?:anyway )${end.source}`))) {
      const left = pressing(this.snapshot).length
      return this.commands([{ type: 'turn.end', force: true }], left ? `End turn ${this.snapshot.turn.number} anyway, leaving ${count(left, 'open loop')}.` : `End turn ${this.snapshot.turn.number}.`)
    }
    if (!phrase.is(end) && !(phrase.is(/next turn/) && !this.focused)) return undefined
    const left = pressing(this.snapshot)
    if (left.length > 0) {
      return this.answer(`${count(left.length, 'loop')} still ${left.length === 1 ? 'needs' : 'need'} you, first ${loopOwner(left[0]!, this.snapshot)}. Say "next" to see it, or "end turn anyway".`)
    }
    return this.commands([{ type: 'turn.end', force: false }], `End turn ${this.snapshot.turn.number}.`)
  }

  /* ------------------------------------------------- answering loops */

  private requestOf(loop: Loop | undefined): PendingRequest | undefined {
    return loop?.requestId ? this.units.find((unit) => unit.id === loop.unitId)?.requests.find((request) => request.id === loop.requestId) : undefined
  }

  private focusedReply(phrase: Phrase): Intent | undefined {
    const loop = this.focused
    if (!loop) return undefined
    const unit = this.units.find((u) => u.id === loop.unitId)
    const request = this.requestOf(loop)
    if (unit && request) {
      const reply = this.replyTo(unit, request, phrase)
      if (reply) return reply
    }
    const delay = readDelay(phrase)
    if (delay) return this.snooze(loop, delay)
    if (isDone(phrase) || (loop.kind === 'report' && phrase.is(/ok|okay|alright/))) return this.close(loop)
    if (!request && unit && loop.kind === 'reply' && phrase.length <= 6) {
      // The unit asked in prose, so a yes or no is simply the next message to it.
      const said = verdict(phrase)
      if (said?.kind === 'approve' || said?.kind === 'deny') return this.order([unit], phrase.text)
    }
    return undefined
  }

  /** "Approve, Ada" and "deny Ada's request": a reply that says whose request it is about, whatever is on screen. */
  private namedReply(phrase: Phrase): Intent | undefined {
    const verb = phrase.match(/(?:please )?(?:approve|allow|deny|reject)/)
    const object = verb && verb.rest.length > 0 ? matchName(verb.rest, this.units, 'bare') : undefined
    if (object?.kind === 'found' && verb!.rest.after(object.count).is(/(?:(?:request|command|plan))?(?:to (?:do|run) (?:it|that|this))?/)) {
      return this.direct([object.item], phrase.first(verb!.count), '', 'told')
    }
    const { unit, said } = this.trailingName(phrase) ?? {}
    return unit && said && (verdict(said) || readDelay(said) || isDone(said)) ? this.direct([unit], said, said.text, 'told') : undefined
  }

  /** "Run the tests, Ada." */
  private trailingName(phrase: Phrase): { unit: Unit; said: Phrase } | undefined {
    for (let words = Math.min(4, phrase.length - 1); words >= 1; words--) {
      const at = phrase.length - words
      if (!phrase.words[at - 1]!.pause) continue
      const match = matchName(phrase.after(at), this.units, 'bare')
      if (match?.kind === 'found' && match.count === words) return { unit: match.item, said: phrase.first(at) }
    }
    return undefined
  }

  private close(loop: Loop): Intent {
    const who = loopOwner(loop, this.snapshot)
    if (!needsNoAnswer(loop)) return this.unclear(`${who} needs an answer: ${excerpt(loop.title, 100)}`)
    return this.commands([{ type: 'loop.close', loopId: loop.id }], `Close: ${excerpt(loop.title, 100)}`)
  }

  private snooze(loop: Loop, delay: NonNullable<ReturnType<typeof readDelay>>): Intent {
    const who = loopOwner(loop, this.snapshot)
    if (delay === 'next-turn') {
      return this.commands([{ type: 'loop.snooze', loopId: loop.id, snooze: { untilTurn: this.snapshot.turn.number + 1 } }], `Snooze ${who} until next turn.`)
    }
    if (delay === 'tomorrow') {
      const morning = new Date()
      morning.setDate(morning.getDate() + 1)
      morning.setHours(9, 0, 0, 0)
      return this.commands([{ type: 'loop.snooze', loopId: loop.id, snooze: { until: morning.getTime() } }], `Snooze ${who} until tomorrow at 9.`)
    }
    const { minutes } = delay
    if (minutes > 7 * 24 * 60) return this.unclear('That is too long to snooze. Try up to a week.')
    const span = minutes % 60 === 0 ? count(minutes / 60, 'hour') : count(minutes, 'minute')
    return this.commands([{ type: 'loop.snooze', loopId: loop.id, snooze: { until: Date.now() + minutes * 60_000 } }], `Snooze ${who} for ${span}.`)
  }

  /** A reply to one particular request. Undefined when the phrase is not one. */
  private replyTo(unit: Unit, request: PendingRequest, phrase: Phrase): Intent | undefined {
    if (request.kind === 'question') return this.replyToQuestion(unit, request, phrase)
    const said = verdict(phrase)
    if (request.kind === 'form') {
      if (said?.kind === 'deny') return this.respond(unit, request, { optionId: 'decline', message: said.reason }, `Decline ${unit.name}'s form: ${excerpt(request.title, 100)}`)
      return said ? this.unclear(`${unit.name} needs details filled in. Do that on the card.`) : undefined
    }
    // A plan's options say how to go on ("Approve, edit freely"), so naming one in full picks it.
    const named = request.options.filter((option) => option.role !== 'allow-always' && phrase.length > 1 && Phrase.of(option.label).norm === phrase.norm)
    if (request.kind === 'plan' && named.length === 1) {
      return this.respond(unit, request, { optionId: named[0]!.id }, `Answer ${unit.name}'s plan: ${named[0]!.label}`)
    }
    if (!said) return undefined
    if (said.kind === 'doubtful') return this.unclear(said.hint)
    const what = request.kind === 'plan' ? `${unit.name}'s plan` : `${unit.name}: ${excerpt(request.title, 120)}`
    if (said.kind === 'deny') {
      const option = denyOnce(request)
      if (!option) return this.unclear('There is no single way to say no to this one. Choose on the card.')
      const because = said.reason ? `, saying: ${excerpt(said.reason, 120)}` : ''
      return this.respond(unit, request, { optionId: option.id, message: said.reason }, `${request.kind === 'plan' ? 'Turn down' : 'Deny'} ${what}${because}`)
    }
    const option = allowOnce(request)
    if (!option) return this.unclear(`This can be approved in more than one way. Choose on the card.`)
    return this.respond(unit, request, { optionId: option.id }, request.kind === 'plan' ? `Approve ${what}: ${option.label}` : `Allow ${what} (${option.label.toLowerCase()})`)
  }

  private replyToQuestion(unit: Unit, request: Extract<PendingRequest, { kind: 'question' }>, phrase: Phrase): Intent | undefined {
    const free = phrase.match(/(?:the )?(?:answer|reply)(?: is| with)?|(?:say|tell (?:them|him|her|it))/)
    const question = answerable(request)
    if (!question) {
      const attempt = free || verdict(phrase) || request.questions.some((q) => pickOptions(phrase, q.options, q.multiSelect).length > 0)
      if (!attempt) return undefined
      return this.unclear(request.questions.length > 1 ? `${unit.name} has ${request.questions.length} questions. Answer them on the card.` : `${unit.name} is asking for something secret. Type it on the card.`)
    }
    const picked = pickOptions(phrase, question.options, question.multiSelect)
    if (picked.length > 0) {
      const labels = picked.map((option) => option.label)
      return this.answerQuestion(unit, request, { [question.id]: labels }, list(labels))
    }
    const index = /^(?:option|number|choice) (\S+)$/.exec(phrase.norm)
    if (index && question.options.length > 0) return this.unclear(`There is no ${phrase.norm}. ${unit.name} offers ${count(question.options.length, 'option')}.`)
    if (free && free.rest.length > 0 && question.allowText) return this.answerQuestion(unit, request, { [question.id]: free.rest.text }, free.rest.text)
    const said = verdict(phrase)
    if (!said) return undefined
    if (question.allowText && question.options.length === 0 && said.kind !== 'doubtful') return this.answerQuestion(unit, request, { [question.id]: phrase.text }, phrase.text)
    if (said.kind === 'deny' && said.reason && question.allowText) return this.answerQuestion(unit, request, { [question.id]: phrase.text }, phrase.text)
    return this.unclear(`${unit.name} asks: ${excerpt(question.text, 120)} ${question.options.length ? `Say ${list(question.options.map((option) => option.label), 'or')}.` : ''}`.trim())
  }

  private answerQuestion(unit: Unit, request: PendingRequest, answers: Record<string, string[] | string>, say: string): Intent {
    return this.respond(unit, request, { answers }, `Answer ${unit.name}: ${excerpt(say, 200)}`)
  }

  private respond(unit: Unit, request: PendingRequest, response: CommandOf<'unit.respond'>['response'], say: string): Intent {
    const clean = Object.fromEntries(Object.entries(response).filter(([, value]) => value !== undefined))
    return this.commands([{ type: 'unit.respond', unitId: unit.id, requestId: request.id, response: clean }], say)
  }

  /** "Yes", "later" or "done" with nothing on screen that they could refer to. */
  private looseReply(phrase: Phrase): Intent | undefined {
    const said = verdict(phrase)
    const { focused } = this
    const nothing = 'Nothing is open in front of you. Say "next" to see what needs you.'
    if (focused) {
      const pure = said?.kind === 'approve' || (said?.kind === 'deny' && !said.reason)
      return pure ? this.unclear(`${loopOwner(focused, this.snapshot)} is not asking for approval here.`) : undefined
    }
    if (said?.kind === 'approve' || (said?.kind === 'doubtful' && !said.more) || (said?.kind === 'deny' && !said.reason)) return this.unclear(nothing)
    if (readDelay(phrase) || isDone(phrase)) return this.unclear(nothing)
    return undefined
  }

  /* ------------------------------------------------------- navigation */

  private navigation(phrase: Phrase): Intent | undefined {
    if (phrase.is(/(?:cancel|cancel that|never mind|nevermind|forget it|scratch that|wait|nothing)(?: (?:please|sorry))?/)) return this.answer('Nothing sent.')
    if (phrase.is(/(?:please )?(?:next|next one|next loop|next please|the next one|show me the next one|go to the next one|skip|skip it|skip this|skip that|skip this one|move on|what's next|what is next)/)) {
      return this.snapshot.loops.some((loop) => loop.state === 'open') ? this.ui({ kind: 'next-loop' }, 'Next.') : this.answer('Nothing needs you.')
    }
    if (phrase.is(/(?:previous|previous one|previous loop|the previous one|back|go back|go back one|back one|last one)/)) return this.ui({ kind: 'previous-loop' }, 'Back.')
    if (phrase.is(/(?:what|who|does anything|does anyone|anything|is there anything that)(?: still| else)? needs? (?:me|my attention|attention|my input)(?: (?:now|next|right now))?|what do you need(?: from me)?|(?:what's|what is|who's|who is) (?:waiting|blocked|waiting (?:for|on) me|blocked on me)|what(?:'s| is) (?:open|left)/)) {
      return pressing(this.snapshot).length > 0 && !this.focused ? this.ui({ kind: 'next-loop' }, whatNeedsYou(this.snapshot)) : this.answer(whatNeedsYou(this.snapshot))
    }
    if (phrase.is(/(?:please )?(?:brief me|briefing|give me a (?:briefing|summary|status update|rundown)|status|status report|status update|sit ?rep|report|what's (?:happening|going on|up)|what is (?:happening|going on)|catch me up|summary|how are we doing|how's it going)(?: please)?/)) return this.answer(briefing(this.snapshot))
    if (this.focused && phrase.is(/(?:please )?(?:read (?:it|this|that)(?: (?:to me|out|out loud|aloud|again))?|repeat (?:it|that)|say that again|what does it say|what is it|what's it about|what does (?:he|she|it|they) want|what are (?:the|my) (?:options|choices)|read (?:me )?the (?:question|options|request|report))/)) {
      const request = this.requestOf(this.focused)
      const options = request?.kind === 'question' ? (answerable(request)?.options ?? []).map((option, index) => `${index + 1}: ${option.label}.`) : []
      return this.answer([`${loopOwner(this.focused, this.snapshot)}: ${sentence(this.focused.title)}`, this.focused.detail, ...options].join(' ').trim())
    }
    if (phrase.is(/(?:close|dismiss|hide|exit|leave)(?: (?:the |this )?(?:panel|window|overview|ledger|settings|diff|terminal|dialog))?/)) return this.ui({ kind: 'close-panel' }, 'Closed.')
    return this.open(phrase) ?? this.select(phrase)
  }

  private open(phrase: Phrase): Intent | undefined {
    const PANELS: [RegExp, Extract<UiAction, { kind: 'open' }>['panel'], string][] = [
      [/overview|map overview|army list|list of units|all units|all agents/, 'overview', 'the overview'],
      [/ledger|history|turn history|accounts|costs/, 'ledger', 'the ledger'],
      [/settings|preferences|options/, 'settings', 'settings'],
      [/diff|diffs|changes|uncommitted changes|the code changes/, 'diff', 'the changes'],
      [/terminal|shell|console/, 'terminal', 'the terminal'],
      [/new unit|new agent|new unit dialog/, 'new-unit', 'the new unit dialog'],
      [/found city|new city|new project/, 'found-city', 'the new city dialog'],
    ]
    if (phrase.is(/(?:found|add|create|open|start) (?:a |another )?(?:new )?(?:city|project)|(?:new|found) (?:city|project)/)) return this.ui({ kind: 'open', panel: 'found-city' }, 'Open the new city dialog.')
    if (phrase.is(/(?:(?:add|create|make|spawn|start|recruit) )?(?:a |an |another )?(?:new )?(?:unit|agent)/) && !phrase.is(/unit|agent/)) return this.ui({ kind: 'open', panel: 'new-unit' }, 'Open the new unit dialog.')
    const asked = phrase.match(/(?:please )?(?:open(?: up)?|show(?: me)?|view|go to|bring up|pull up|see)(?: (?:the|my))?/)
    const rest = asked?.rest ?? phrase
    for (const [pattern, panel, label] of PANELS) {
      if (rest.is(new RegExp(`(?:${pattern.source})(?: (?:panel|screen|window|please))?`)) && (asked || /overview|ledger|settings|diff|terminal|preferences/.test(rest.norm))) {
        return this.ui({ kind: 'open', panel }, `Open ${label}.`)
      }
    }
    if (!asked) return undefined
    // "Show Ada's changes": there is one selection, and panels follow it.
    const owner = matchName(rest, this.units, 'directed')
    if (owner?.kind !== 'found') return undefined
    const what = rest.after(owner.count)
    const panel = what.is(/(?:diff|diffs|changes|code changes)/) ? 'diff' : what.is(/terminal|shell|console/) ? 'terminal' : undefined
    if (!panel) return undefined
    const label = panel === 'diff' ? 'the changes' : 'the terminal'
    return owner.item.id === this.selected?.id
      ? this.ui({ kind: 'open', panel }, `Open ${label}.`)
      : this.ui({ kind: 'select-unit', unitId: owner.item.id }, `Select ${owner.item.name}. Then say "open ${label.slice(4)}".`)
  }

  private select(phrase: Phrase): Intent | undefined {
    const asked = phrase.match(/(?:please )?(?:select|go to|take me to|fly to|jump to|focus|focus on|show(?: me)?|find|open|switch to|look at|where is|where's)(?: (?:the|my))?(?: (?:unit|agent|city|project))?/)
    const rest = asked?.rest ?? phrase
    if (rest.length === 0) return undefined
    // On its own a name has to be unmistakable: "Webb." is a poor reason to fly somewhere.
    const whole = <T extends Unit | City>(match: NameMatch<T> | undefined) =>
      match && match.count === rest.length && (asked || (match.kind === 'found' && match.score >= 0.85)) ? match : undefined
    const unit = whole(matchName(rest, this.units, asked ? 'directed' : 'vocative'))
    const city = whole(matchCity(rest, this.cities, asked ? 'directed' : 'vocative'))
    const [unitScore, cityScore] = [unit, city].map((match) => (match?.kind === 'found' ? match.score : 0)) as [number, number]
    if (unit?.kind === 'found' && city?.kind === 'found' && unitScore === cityScore) {
      return this.unclear(`"${rest.text}" is both a unit and a city. Say "select unit" or "select city".`)
    }
    if (unit?.kind === 'found' && unitScore > cityScore) return this.ui({ kind: 'select-unit', unitId: unit.item.id }, `Select ${unit.item.name}.`)
    if (city?.kind === 'found') return this.ui({ kind: 'select-city', cityId: city.item.id }, `Go to ${city.item.name}.`)
    const doubtful = unit?.kind === 'ambiguous' ? unit : city?.kind === 'ambiguous' ? city : undefined
    return doubtful && this.confusion(doubtful)
  }

  /* -------------------------------------------------------- questions */

  private question(phrase: Phrase): Intent | undefined {
    if (phrase.is(/(?:how much|what)(?: money| cash)?(?: have| did| has| does| is)?(?: (?:we|i|this|it|all this|that))?(?: (?:all|been))? ?(?:spent|spend|spending|cost|costing|used)(?: (?:so far|today|this turn|in total|already|up to now|on tokens))*|how many tokens(?: have| did)?(?: we| i)?(?: (?:used|spent|use|burned|burnt))?(?: (?:so far|this turn))?|(?:what's|what is|what are) (?:the|our|my) (?:total )?(?:cost|costs|spend|spending|bill)(?: so far)?/)) return this.answer(spending(this.snapshot))
    if (phrase.is(/(?:what|which) turn (?:is it|is this|are we on|are we in)/)) return this.answer(`Turn ${this.snapshot.turn.number}.`)
    const crowd = phrase.match(/(?:how many|who's|who|which)(?: of (?:them|the units|the agents|my units|my agents))?(?: (?:units|agents|people|of them))?(?: (?:is|are|do we have|have i got))?(?: (?:currently|still|now))?/)
    if (crowd && /^(?:how many|who's|who|which) /.test(phrase.norm)) {
      const state = crowd.rest.norm.replace(/ ?(?:right now|now|currently|at the moment|still)$/, '')
      const activity: Activity | undefined =
        /^(?:working|busy|running|active)$/.test(state) ? 'working'
        : /^(?:idle|free|available|doing nothing|sleeping|not working)$/.test(state) ? 'idle'
        : /^(?:waiting|blocked|waiting (?:for|on) me)$/.test(state) ? 'waiting'
        : /^(?:stuck|failed|failing|broken)$/.test(state) ? 'failed'
        : undefined
      if (activity) return this.answer(whoIs(activity, this.snapshot))
      if (state === '' && phrase.is(/how many (?:units|agents)(?: (?:do we have|have i got|are there))?/)) return this.answer(`${count(this.units.length, 'unit')} in ${count(this.cities.length, 'city', 'cities')}.`)
    }
    if (phrase.is(/how many (?:units|agents)(?: (?:do (?:we|i) have|are there|have (?:we|i) got))?/)) return this.answer(`${count(this.units.length, 'unit')} in ${count(this.cities.length, 'city', 'cities')}.`)

    const owner = matchName(phrase, this.units, 'bare')
    if (owner?.kind === 'found' && phrase.words[owner.count - 1]!.norm.endsWith("'s") && phrase.after(owner.count).is(/(?:status|progress|activity)/)) {
      return this.answer(describeUnit(owner.item, this.snapshot))
    }
    if (phrase.is(/(?:what's|what is|what) (?:in|on) (?:the|my|our) back ?log/)) {
      const city = this.currentCity()
      return city ? this.answer(this.describeBacklog(city)) : this.unclear('Which backlog? Name the city.')
    }
    const about = phrase.match(/(?:what's|what is|whats|what are|how's|how is|hows|how are|is|(?:what's |what is )?(?:the )?status (?:of|on|for)|status|check on|check in on|brief me on|tell me about|what does|what's up with|what is up with)/)
    if (!about || about.rest.length === 0) return undefined
    const backlog = about.rest.match(/(?:in )?(?:the )?/)!
    const inBacklog = matchCity(backlog.rest, this.cities, 'directed')
    if (inBacklog?.kind === 'found' && backlog.rest.after(inBacklog.count).is(/back ?log/)) return this.answer(this.describeBacklog(inBacklog.item))
    const TAIL = /(?:(?:doing|up to|working on|busy with|working|at|going|getting on|getting along|stuck|idle|done|finished|busy|waiting for|waiting on|blocked on|want|need|status)(?: (?:right now|now|at the moment|today|there|here|with it))*|right now|now)?/
    const unit = matchName(about.rest, this.units, 'directed')
    if (unit && about.rest.after(unit.count).is(TAIL)) {
      if (unit.kind === 'found') return this.answer(describeUnit(unit.item, this.snapshot))
      if (unit.kind === 'ambiguous') return this.confusion(unit)
    }
    const cityPhrase = about.rest.match(/(?:happening |going on )?(?:in|with|at)/)?.rest ?? about.rest
    const city = matchCity(cityPhrase, this.cities, 'directed')
    if (city?.kind === 'found' && (cityPhrase.after(city.count).match(/(?:project|city)/)?.rest ?? cityPhrase.after(city.count)).is(TAIL)) return this.answer(describeCity(city.item, this.snapshot))
    if (this.selected && about.rest.is(/(?:he|she|it|they|this one|that one|this unit) (?:doing|up to|working on|going)(?: (?:right )?now)?/)) return this.answer(describeUnit(this.selected, this.snapshot))
    return undefined
  }

  private describeBacklog({ name, backlog }: City): string {
    if (backlog.length === 0) return `The ${name} backlog is empty.`
    return `${count(backlog.length, 'order')} in the ${name} backlog: ${list(backlog.slice(0, 5).map((order) => excerpt(order.text, 60)))}.`
  }

  /* ---------------------------------------------------------- backlog */

  private backlog(phrase: Phrase): Intent | undefined {
    const direct = phrase.match(/(?:please )?(?:(?:add|put|new|append)(?: (?:this|that|it|something|an item|an order))?(?: (?:to|on|onto|in|into|for))? )?(?:the |my |our )?/)
    // "backlog: …" for the current city, "web backlog: …", "backlog for web: …"
    for (const start of [direct?.rest, phrase]) {
      if (!start) continue
      const said = start !== phrase || phrase.length !== start.length
      const plain = start.match(/(?:back ?log|back-log|back lock)(?: (?:for|of|in) (?:the )?)?/)
      if (plain) {
        const city = /(?:for|of|in)(?: the)?$/.test(phrase.first(phrase.length - plain.rest.length).norm) ? matchCity(plain.rest, this.cities, 'directed') : undefined
        if (city && city.kind !== 'found') return this.confusion(city)
        const colon = start.words[plain.count - 1]!.pause || said || city
        const rest = city ? plain.rest.after(city.count) : plain.rest
        if (colon && rest.length > 0) return this.toBacklog(city?.item ?? this.currentCity(), rest)
      }
      const city = matchCity(start, this.cities, 'directed')
      if (!city || !start.after(city.count).match(/(?:'s )?(?:back ?log|back-log|back lock)/)) continue
      if (city.kind !== 'found') return this.confusion(city)
      return this.toBacklog(city.item, start.after(city.count).match(/(?:back ?log|back-log|back lock)/)!.rest)
    }
    // "add dark mode to the web backlog"
    const add = phrase.match(/(?:please )?(?:add|put|append)/)
    if (!add || !/back[ -]?log/.test(phrase.norm)) return undefined
    for (let i = add.count + 1; i < phrase.length; i++) {
      const tail = phrase.after(i).match(/(?:to|on|onto|in|into) (?:the |my |our )?/)
      if (!tail) continue
      const order = phrase.after(add.count).first(i - add.count)
      if (tail.rest.is(/back ?log|back-log/)) return this.toBacklog(this.currentCity(), order)
      const of = tail.rest.match(/(?:back ?log|back-log) (?:for|of|in)/)
      const city = matchCity(of?.rest ?? tail.rest, this.cities, 'directed')
      if (!city) continue
      const after = (of?.rest ?? tail.rest).after(city.count)
      if (!(of ? after.length === 0 : after.is(/back ?log|back-log/))) continue
      return city.kind === 'found' ? this.toBacklog(city.item, order) : this.confusion(city)
    }
    return undefined
  }

  private toBacklog(city: City | undefined, order: Phrase): Intent {
    if (!city) return this.unclear(`Which backlog? Say, for example, "add to the ${this.cities[0]?.name ?? 'web'} backlog".`)
    const text = order.match(/to(?= )/)?.rest.text ?? order.text
    if (!text || order.is(/it|this|that|this one|that one/)) return this.unclear(`What should go on the ${city.name} backlog?`)
    return this.commands([{ type: 'backlog.add', cityId: city.id, text }], `Add to the ${city.name} backlog: ${excerpt(text, 200)}`)
  }

  private currentCity(): City | undefined {
    const id = this.selected?.cityId ?? this.focused?.cityId ?? (this.cities.length === 1 ? this.cities[0]!.id : undefined)
    return this.cities.find((city) => city.id === id)
  }

  /* -------------------------------------------------------- new units */

  /** "Start Codex in web", as long as a city follows and nothing else. */
  private startEngine(phrase: Phrase): Intent | undefined {
    const start = phrase.match(new RegExp(`(?:please )?(?:start|spawn|launch|add|send|put|open)(?: up)? (${CLAUDE}|${CODEX}) (?:in|to|into|at|on)`))
    const city = start && matchCity(start.rest, this.cities, 'directed')
    if (city?.kind !== 'found' || start!.rest.length !== city.count) return undefined
    return this.recruit(Phrase.of(`new ${start!.groups[0]} agent in ${city.item.name}`))
  }

  private recruit(phrase: Phrase): Intent | undefined {
    const start = phrase.match(new RegExp(
      `(?:please |can you |could you |let's )*(?:(send|spawn|start|start up|create|launch|make|add|get me|get|give me|i need|i want|i'd like|bring in|deploy|recruit|train|open|put|spin up|fire up|set up) )?` +
      `(?:me )?((?:${NUMBER}|another|one more)(?: (?:more|new|fresh))?|new)(?: (?:new|fresh))?(?: (${CLAUDE}|${CODEX}))?(?: (?:coding ))?(?: ?(agents?|units?|workers?))?`,
    ))
    if (!start) return this.startEngine(phrase)
    const [verb, amount = '', engineWord, noun] = start.groups
    // "New Claude in web" is a unit; "add a test" and "create a new agent class" are orders.
    if (!noun && !engineWord) return undefined
    if (!noun && !verb && !/new/.test(phrase.first(start.count).norm)) return undefined
    const how = amount.replace(/ ?(?:more|new|fresh)\b/g, '').trim()
    const total = !how || how === 'another' ? 1 : how === 'one' ? 1 : toNumber(how)
    if (!total || !Number.isInteger(total)) return undefined

    const engine = engineWord ? (new RegExp(`^(?:${CODEX})$`).test(engineWord) ? 'codex' : 'claude') : undefined
    let rest = start.rest
    let name: string | undefined
    let city: City | undefined
    let worktree = false
    let settings: Settings | undefined
    let order: Phrase | undefined

    while (rest.length > 0) {
      const called = rest.match(/(?:called|named|name (?:it|him|her)|by the name of)/)
      if (called && called.rest.length > 0) {
        name = called.rest.first(1).text.replace(/[^\p{L}\p{N}]+$/u, '')
        rest = called.rest.after(1)
        continue
      }
      const tree = rest.match(/(?:and )?(?:in|with|on|using) (?:a|an|its|their|his|her)(?: (?:own|new|separate))? (?:git )?(?:work ?tree|work-tree|branch)/)
      if (tree) { worktree = true; rest = tree.rest; continue }
      const placed = city ? undefined : rest.match(/(?:in|into|to|at|for|on|inside)/)
      const place = placed && placed.rest.length > 0 ? matchCity(placed.rest, this.cities, 'directed') : undefined
      // "to fix the login bug" is an order, not a city, so only a proper match counts.
      if (place && place.kind !== 'near') {
        const after = placed!.rest.after(place.count)
        const ends = after.length === 0 || placed!.rest.words[place.count - 1]!.pause || after.match(/to|and|that|who|which|with|using|in|on|called|named|for/)
        if (ends) {
          if (place.kind === 'ambiguous') return this.confusion(place)
          city = place.item
          rest = after
          continue
        }
      }
      const setup = rest.match(/(?:in|with|on|using)/) && readSettings(rest)
      if (setup && setup.settings.explicit) { settings = setup.settings; rest = setup.rest; continue }
      if (setup && setup.settings.config.model) { settings = setup.settings; rest = setup.rest; continue }
      const goal = rest.match(/(?:and (?:have|get|tell|ask) (?:it|them|him|her) to|and (?:have|make) (?:it|them|him|her)|(?:that|who|which) (?:will|should|can)|to|and|for)/)
      if (goal && goal.rest.length > 0 && !(goal.count === 1 && goal.rest.match(/(?:the|a|an|my|our)/) && rest.match(/to/))) {
        const second = matchCity(goal.rest, this.cities, 'directed')
        if (city && second?.kind === 'found' && second.count === goal.rest.length) return this.unclear('One city at a time, please.')
        order = goal.rest
        break
      }
      if (rest !== start.rest && rest.raw && this.pausedBefore(rest)) { order = rest; break }
      if (rest === start.rest && this.pausedBefore(rest)) { order = rest; break }
      // Something else follows, as in "add a unit test": not a request for a unit after all.
      if (placed && noun && engineWord) return this.unclear(`I do not know the city in "${placed.rest.text}". There is ${list(this.cities.map((c) => c.name))}.`)
      return undefined
    }

    if (!city && order) city = this.cityAtEnd(order)
    city ??= this.currentCity()
    if (!city) {
      return this.cities.length === 0
        ? this.unclear('There is no city yet. Found one first.')
        : this.unclear(`Which city? There is ${list(this.cities.map((c) => c.name))}.`)
    }
    if (total > 8) return this.unclear(`${total} units is a lot to start by voice. Ask for up to 8.`)
    const problem = this.engineProblem(engine)
    if (problem) return this.unclear(problem)
    if (name && this.units.some((unit) => unit.name.toLowerCase() === name.toLowerCase())) return this.unclear(`There already is a unit called ${name}.`)

    const text = order?.text
    const command: CommandOf<'unit.spawn'> = {
      type: 'unit.spawn', cityId: city.id, via: 'text',
      ...(engine && { engine }), ...(name && total === 1 && { name }), ...(text && { order: text }), ...(worktree && { worktree }),
      ...(settings && Object.keys(settings.config).length > 0 && { config: settings.config }),
    }
    const kind = engine ? `${ENGINE_NAMES[engine]} unit` : 'unit'
    const extras = [name && total === 1 ? `called ${name}` : '', worktree ? 'in its own worktree' : '', settings ? this.describeConfig(settings.config) : ''].filter(Boolean)
    const say = `${total === 1 ? 'New' : total} ${kind}${total === 1 ? '' : 's'} in ${city.name}${extras.length ? `, ${extras.join(', ')}` : ''}${text ? `: ${excerpt(text, 160)}` : ', waiting for orders'}`
    return this.commands(Array.from({ length: total }, () => ({ ...command })), say)
  }

  private pausedBefore(phrase: Phrase): boolean {
    const index = this.phrase.words.length - phrase.words.length - 1
    return this.phrase.words[index]?.pause ?? false
  }

  /** "… to fix the login bug in web": the city can come last, and stays in the order's text. */
  private cityAtEnd(order: Phrase): City | undefined {
    for (let i = Math.max(1, order.length - 5); i < order.length; i++) {
      const place = order.after(i).match(/(?:in|at|for|on)/)
      const city = place && matchCity(place.rest, this.cities, 'bare')
      if (city?.kind === 'found' && city.count === place!.rest.length) return city.item
    }
    return undefined
  }

  private engineProblem(engine: Unit['engine'] | undefined): string | undefined {
    const status = engine && this.snapshot.engines.find((candidate) => candidate.id === engine)
    if (!status || status.installed) return undefined
    return `${ENGINE_NAMES[engine]} is not available here. ${status.problem ?? ''}`.trim()
  }

  /* ------------------------------------------------------------- stop */

  private stop(phrase: Phrase): Intent | undefined {
    if (phrase.is(STOP)) {
      if (phrase.is(/(?:stop|cancel|halt|pause) everything/)) return this.interrupt(this.units)
      const unit = this.selected ?? this.units.find((u) => u.id === this.focused?.unitId)
      return unit ? this.interrupt([unit]) : this.unclear('Stop whom? Say "stop Ada" or "everyone, stop".')
    }
    const stop = phrase.match(/(?:please )?(?:stop|halt|interrupt|abort|pause|freeze)/)
    if (!stop) return undefined
    const target = this.address(stop.rest, 'directed')
    if (!target) return undefined
    const rest = 'units' in target ? target.rest : undefined
    if (!('units' in target)) return target.whole ? target.intent : undefined
    return rest!.is(/(?:(?:please|now|right now|working|immediately))?/) ? this.interrupt(target.units) : undefined
  }

  private interrupt(units: Unit[]): Intent {
    const busy = units.filter((unit) => ['working', 'waiting', 'starting'].includes(unit.status))
    if (busy.length === 0) return this.answer(units.length === 1 ? `${units[0]!.name} is not working on anything.` : 'Nobody there is working.')
    return this.commands(busy.map((unit) => ({ type: 'unit.interrupt', unitId: unit.id })), `Stop ${this.namesOf(busy)}.`)
  }

  /* --------------------------------------------------------- settings */

  private settingsFor(phrase: Phrase): Intent | undefined {
    const verb = phrase.match(/(?:please )?(?:set|put|switch|swap|change|move|turn|give|convert|make|hand|use|run|run on|run with|go|go into|enter|let)(?: over)?/)
    if (verb) {
      const start = verb.rest.match(/(?:the )?(?:model|stance|mode|engine)(?: (?:for|of|on))?/)?.rest ?? verb.rest
      const direct = readSettings(this.dropLink(start))
      if (direct && (direct.settings.explicit || direct.settings.engine || direct.settings.config.model)) {
        const { rest, settings } = direct
        // "switch to Codex", "use opus for Ada"
        const forWhom = rest.match(/(?:for|on)/)
        const target = forWhom && this.address(forWhom.rest, 'directed')
        if (target && 'units' in target && target.rest.length === 0) return this.configure(target.units, settings)
        if (rest.length === 0 || (this.pausedBefore(rest) && settings.engine) || (settings.engine && rest.match(/and|then/))) return this.forSelected((unit) => this.configure([unit], settings, rest))
      }
      const target = this.address(start, 'directed')
      if (target && !('units' in target)) {
        return target.whole || readSettings(this.dropLink(start.after(target.count))) ? target.intent : undefined
      }
      if (target) {
        const spoken = this.dropLink(target.rest)
        const wanted = readSettings(spoken)
        if (wanted) {
          const { settings, rest } = wanted
          if (rest.length === 0) return this.configure(target.units, settings)
          if (settings.engine && (this.pausedBefore(rest) || rest.match(/and|then/))) return this.configure(target.units, settings, rest)
        }
      }
      return undefined
    }
    // "Plan mode." on its own
    const bare = readSettings(phrase)
    if (bare?.settings.explicit && bare.rest.length === 0) {
      if (bare.settings.config.stance === 'full' && this.focused?.requestId) return this.unclear('Say who gets full access, for example "give Ada full access".')
      return this.forSelected((unit) => this.configure([unit], bare.settings))
    }
    return undefined
  }

  /** Skips "'s model to", "over to", "to use" and the like between a name and a setting. */
  private dropLink(phrase: Phrase): Phrase {
    return phrase.match(/(?:(?:over|back|the|her|his|its|their|model|stance|mode|engine|to|into|in|on|onto|with|use|run|be|a) )*(?:over|back|the|her|his|its|their|model|stance|mode|engine|to|into|in|on|onto|with|use|be|a)/)?.rest ?? phrase
  }

  private forSelected(act: (unit: Unit) => Intent): Intent {
    return this.selected ? act(this.selected) : this.unclear('No unit is selected. Say who, for example "set Ada to plan mode".')
  }

  private configure(units: Unit[], settings: Settings, then?: Phrase): Intent {
    const { engine, config, carryOn } = settings
    const problem = this.engineProblem(engine)
    if (problem) return this.unclear(problem)
    const claudeModel = config.model !== undefined && !config.model.startsWith('gpt-')
    const commands: RealmCommand[] = []
    const lines: string[] = []
    for (const unit of units) {
      const target = engine ?? unit.engine
      if (config.model && target !== 'sim' && claudeModel !== (target === 'claude')) {
        const other = claudeModel ? 'Claude' : 'Codex'
        return this.unclear(`${unit.name} ${engine ? 'would run' : 'runs'} on ${ENGINE_NAMES[target]}, which has no ${config.model}. Say "switch ${unit.name} to ${other}" first.`)
      }
      const patch = Object.keys(config).length > 0 ? config : undefined
      if (engine && engine !== unit.engine) {
        commands.push({ type: 'unit.swap', unitId: unit.id, engine, ...(patch && { config: patch }), carryOn })
        lines.push(`Switch ${unit.name} from ${ENGINE_NAMES[unit.engine]} to ${ENGINE_NAMES[engine]}${patch ? ` with ${this.describeConfig(patch)}` : ''}${carryOn ? ' and carry on' : ''}`)
      } else if (patch) {
        commands.push({ type: 'unit.configure', unitId: unit.id, patch })
        lines.push(`Set ${unit.name} to ${this.describeConfig(patch)}`)
      } else {
        lines.push(`${unit.name} already runs on ${ENGINE_NAMES[unit.engine]}`)
      }
    }
    const next = then?.match(/(?:and then|and|then)/)?.rest ?? then
    if (next && next.length > 0) {
      for (const unit of units) commands.push({ type: 'unit.order', unitId: unit.id, text: next.text, via: 'text', whenBusy: 'steer' })
      lines.push(`Then: ${excerpt(next.text, 160)}`)
    }
    const say = lines.map((line) => (/[.?!…]$/.test(line) ? line : `${line}.`)).join(' ')
    return commands.length > 0 ? this.commands(commands, say) : this.answer(say)
  }

  private describeConfig({ stance, model, effort }: Settings['config']): string {
    const STANCES = { plan: 'plan mode', ask: 'asking first', edits: 'editing freely', auto: 'auto mode', full: 'full access, so it never asks' } as const
    return list([model ? `model ${model}` : '', effort ? `${effort} effort` : '', stance ? STANCES[stance] : ''].filter(Boolean))
  }

  /* ----------------------------------------------------------- commit */

  private commit(phrase: Phrase, unit?: Unit): Intent | undefined {
    const start = phrase.match(/(?:please |go ahead and )?commit(?: (?:it|this|that|everything|all|all of it|all changes|(?:all )?(?:the|your|my|these|those) (?:changes|work|files)))?/)
    if (!start) return undefined
    let rest = start.rest
    let city: City | undefined
    let owner = unit
    if (!owner) {
      const place = rest.match(/(?:in|for|on|from|to)/)?.rest ?? rest
      const byUnit = place.length > 0 ? matchName(place, this.units, 'directed') : undefined
      const byCity = place.length > 0 ? matchCity(place, this.cities, 'directed') : undefined
      const best = [byUnit, byCity].filter((match) => match?.kind === 'found').sort((a, b) => b!.score - a!.score)[0]
      if (best) {
        if (best === byUnit) owner = byUnit?.kind === 'found' ? byUnit.item : undefined
        else city = byCity?.kind === 'found' ? byCity.item : undefined
        rest = place.after(best.count).match(/(?:changes|work)/)?.rest ?? place.after(best.count)
      }
    }
    const worded = rest.match(/(?:and )?(?:(?:with|using)(?: (?:the|a))?(?: commit)? (?:message|note|comment)(?: (?:saying|that says))?|as|message|saying)/)
    // "commit and push", "commit the parser fix separately": work for the agent.
    if (rest.length > 0 && !(worded && worded.rest.length > 0)) return undefined
    const message = worded?.rest.text
    if (!owner && !city) {
      const loopUnit = this.focused?.kind === 'changes' ? this.units.find((u) => u.id === this.focused!.unitId) : undefined
      if (this.focused?.kind === 'changes' && !loopUnit) city = this.cities.find((c) => c.id === this.focused!.cityId)
      else owner = loopUnit ?? this.selected
      if (!owner && !city) city = this.currentCity()
    }
    city ??= this.cities.find((c) => c.id === owner?.cityId)
    if (!city) return this.unclear('Commit where? Say, for example, "commit web".')
    if (!city.git) return this.unclear(`${city.name} is not a git repository.`)
    const where = owner?.worktree ? `${owner.name}'s worktree` : city.name
    if (!owner?.worktree && city.git.changedFiles === 0) return this.answer(`Nothing to commit in ${city.name}.`)
    const words = message || excerpt(owner?.objective ?? '', 72) || `Work from turn ${this.snapshot.turn.number}`
    return this.commands([{ type: 'city.commit', cityId: city.id, ...(owner && { unitId: owner.id }), message: words }], `Commit everything in ${where}: "${excerpt(words, 100)}"`)
  }

  /* --------------------------------------------------- unit upkeep */

  private manage(phrase: Phrase): Intent | undefined {
    const rename = phrase.match(/(?:please )?rename/)
    if (rename) {
      const unit = matchName(rename.rest, this.units, 'directed')
      const to = unit?.kind === 'found' ? rename.rest.after(unit.count).match(/(?:to|as)/) : undefined
      if (unit?.kind === 'found' && unit.score >= 0.85 && to && to.rest.length > 0 && to.rest.length <= 2) {
        const name = to.rest.text.replace(/[^\p{L}\p{N}]+$/u, '')
        return this.commands([{ type: 'unit.rename', unitId: unit.item.id, name }], `Rename ${unit.item.name} to ${name}.`)
      }
      return undefined
    }
    const disband = phrase.match(/(?:please )?(?:disband|dismiss|retire)/)
    if (disband) {
      const unit = matchName(disband.rest, this.units, 'directed')
      if (!unit || unit.count !== disband.rest.length) return undefined
      // There is no undo, so a name that only sounds right is not enough.
      if (unit.kind !== 'found' || unit.score < 1) return unit.kind === 'found' ? this.unclear(`I heard "${disband.rest.text}". Did you mean ${unit.item.name}?`) : this.confusion(unit)
      return this.commands([{ type: 'unit.disband', unitId: unit.item.id }], `Disband ${unit.item.name}.`)
    }
    return undefined
  }

  /** "Snooze Ada for ten minutes" */
  private snoozeUnit(phrase: Phrase): Intent | undefined {
    const snooze = phrase.match(/(?:please )?snooze/)
    if (!snooze) return undefined
    const unit = matchName(snooze.rest, this.units, 'directed')
    if (unit?.kind !== 'found') return unit && this.confusion(unit)
    const rest = snooze.rest.after(unit.count)
    const delay = rest.length === 0 ? 'next-turn' : readDelay(rest.match(/(?:until|till)/)?.rest ?? rest)
    return delay && this.forLoopOf(unit.item, (loop) => this.snooze(loop, delay))
  }

  private forLoopOf(unit: Unit, act: (loop: Loop) => Intent): Intent {
    const loops = this.snapshot.loops.filter((loop) => loop.unitId === unit.id && loop.state === 'open')
    if (loops.length === 0) return this.answer(`${unit.name} does not need anything from you.`)
    const [loop] = loops
    return loops.length === 1 ? act(loop!) : this.unclear(`${unit.name} has ${loops.length} open loops. Say "next" to go through them.`)
  }

  /* ----------------------------------------------- talking to units */

  /**
   * Reads whom something is meant for: names, "Ada and Kepler", "everyone in web".
   * `whole` on a failure means the phrase holds nothing but the doubtful name.
   */
  private address(phrase: Phrase, position: Position): { units: Unit[]; rest: Phrase } | { intent: Intent; count: number; whole: boolean } | undefined {
    const units: Unit[] = []
    let rest = phrase
    for (;;) {
      const everyone = rest.match(EVERYONE) ?? (position === 'directed' ? rest.match(/(?:the|my|our) (?:units|agents)/) : undefined)
      if (everyone) {
        const within = everyone.rest.match(WITHIN)
        const place = within && matchCity(within.rest, this.cities, 'directed')
        if (place && place.kind !== 'found') return { intent: this.confusion(place), count: everyone.count, whole: true }
        if (within && !place && !rest.words[everyone.count - 1]!.pause) {
          return { intent: this.unclear(`I do not know the city in "${within.rest.text}". There is ${list(this.cities.map((city) => city.name))}.`), count: everyone.count, whole: true }
        }
        const crowd = place ? this.units.filter((unit) => unit.cityId === place.item.id) : this.units
        if (crowd.length === 0) return { intent: this.unclear(place ? `There are no units in ${place.item.name}.` : 'There are no units yet.'), count: everyone.count, whole: true }
        units.push(...crowd)
        rest = place ? within!.rest.after(place.count) : everyone.rest
      } else {
        const listed = units.length === 0 && this.listFollows(rest)
        const match = matchName(rest, this.units, position === 'bare' && (rest.words[0]?.pause || listed) ? 'vocative' : position)
        if (!match) {
          if (units.length === 0) return undefined
          break
        }
        if (match.kind !== 'found') return units.length > 0 || match.kind === 'ambiguous' || position === 'directed' || listed || rest.words[match.count - 1]!.pause
          ? { intent: this.confusion(match), count: match.count, whole: match.count === rest.length } : undefined
        // Somewhere further on in "Ada, tell the web team" there may be an ordinary word that resembles a name.
        units.push(match.item)
        rest = rest.after(match.count)
      }
      const joint = rest.match(/and|plus|&/)
      const next = joint?.rest ?? rest
      if (next.length === 0) break
      const another = next.match(EVERYONE) ? undefined : matchName(next, this.units, 'bare')
      if (another?.kind !== 'found') break
      // "Ada, Kepler broke the build": a name after a pause is only another addressee when a list follows.
      if (!joint && !(phrase !== rest && this.listFollows(next.after(another.count - 1)) && this.pausedBefore(next))) break
      rest = next
    }
    return { units: [...new Set(units)], rest }
  }

  /** Whether the first word is followed by "and <a unit's name>". */
  private listFollows(phrase: Phrase): boolean {
    const joint = phrase.after(1).match(/and/)
    const next = joint && matchName(joint.rest, this.units, 'bare')
    return next?.kind === 'found' && next.score >= 0.85
  }

  private addressed(phrase: Phrase): Intent | undefined {
    const asked = phrase.match(/(?:please |can you |could you |would you |i want you to |go )*(tell|ask|order|instruct|message|remind|have|get|let|make|need|want|send|say to)(?: a message to| word to)?/) ??
      phrase.match(/(?:i )?(?:want|need|would like|i'd like)/)
    if (asked) {
      const verb = asked.groups[0] ?? 'want'
      const told = /tell|ask|order|instruct|message|remind|say to/.test(verb)
      const target = this.address(asked.rest, 'directed')
      if (target && 'units' in target) {
        const passed = this.passOn(verb, target.rest)
        if (passed && (told || passed.linked)) return this.direct(target.units, passed.phrase, passed.text, told ? 'told' : 'order')
        if (told && target.rest.length === 0) return this.unclear(`What should I tell ${this.namesOf(target.units)}?`)
      } else if (target && told) {
        return target.intent
      }
      // "Tell Bartholomew to …" when there is no Bartholomew must not reach the selected unit.
      if (told && /^(?:tell|ask) /.test(phrase.norm) && asked.rest.length > 1) {
        const [, second] = asked.rest.words
        const pronoun = asked.rest.match(/me|us|him|her|them|it|the|a|an|my|for|about/)
        if (!pronoun && /^(?:to|not|that|if|whether|why|what|how|when|where)$/.test(second!.norm)) {
          return this.unclear(`There is no unit called ${asked.rest.first(1).text}.${this.units.length ? ` You have ${list(this.units.slice(0, 6).map((unit) => unit.name))}.` : ''}`)
        }
      }
    }

    const lead = phrase.match(/(?:can|could|would|will|hey|hi|ok|okay|yo)/)
    const start = lead && lead.rest.length > 0 ? lead.rest : phrase
    const target = this.address(start, 'bare')
    if (target && !('units' in target)) return target.intent
    if (target) {
      const { units, rest } = target
      if (rest.length === 0) {
        return units.length === 1 ? this.ui({ kind: 'select-unit', unitId: units[0]!.id }, `Select ${units[0]!.name}.`) : this.unclear(`What should ${this.namesOf(units)} do?`)
      }
      if (rest.match(/and/) && rest.words[1]?.pause) return this.unclear(`I heard ${this.namesOf(units)}, but I do not know ${rest.after(1).first(1).text}.`)
      // "Ada's tests are failing" and "Ada is stuck" talk about a unit, not to it.
      const spoken = start.words[start.length - rest.length - 1]!
      const about = !spoken.pause && (spoken.norm.endsWith("'s") || rest.match(/(?:is|was|are|were|has|had|have|and|or|said|says|does|did)/))
      if (!about) return this.direct(units, rest, rest.text, 'told')
    }

    const trailing = this.trailingName(phrase)
    return trailing && this.direct([trailing.unit], trailing.said, trailing.said.text, 'told')
  }

  /** What is left of "tell Ada to run the tests" once the frame is gone, phrased so it can stand alone. */
  private passOn(verb: string, rest: Phrase): { phrase: Phrase; text: string; linked: boolean } | undefined {
    if (rest.length === 0) return undefined
    const not = rest.match(/not to|to not/)
    if (not && not.rest.length > 0) return { phrase: rest, text: `Do not ${not.rest.text}`, linked: true }
    const link = rest.match(/to|that/)
    if (link && link.rest.length > 0) return { phrase: link.rest, text: link.rest.text, linked: true }
    if (verb === 'ask' && rest.match(/if|whether/)) return { phrase: rest, text: `Tell me ${rest.text}`, linked: true }
    if (verb === 'ask' && rest.match(/for/)) return { phrase: rest, text: `Give me ${rest.after(1).text}`, linked: true }
    // "Have Ada run the tests" needs no link; "want", "need" and "send" do.
    return { phrase: rest, text: rest.text, linked: /have|let|make/.test(verb) }
  }

  /** Something said to particular units: `phrase` to understand it, `text` to pass it on. */
  private direct(units: Unit[], phrase: Phrase, text: string, mode: 'told' | 'order'): Intent {
    const polite = phrase.match(/please/)
    const said = polite && polite.rest.length > 0 ? polite.rest : phrase
    const [unit] = units as [Unit]
    const alone = units.length === 1

    if (said.is(STOP)) return this.interrupt(units)
    if (mode === 'told') {
      const reply = this.directReply(units, said)
      if (reply) return reply
      if (alone && said.is(/(?:status|(?:what's |what is )?(?:the |your )?status|status report|report|report in|what (?:he|she|it|they)(?:'s|'re| is| are) (?:doing|up to|working on)|what are you (?:doing|up to|working on)|how are you doing|how's it going|how is it going|where are you|are you done|are you (?:stuck|busy|working))(?: (?:now|right now|please))?/)) {
        return this.answer(describeUnit(unit, this.snapshot))
      }
    }
    const settings = this.directSettings(units, said)
    if (settings) return settings
    if (alone) {
      const commit = this.commit(said, unit)
      if (commit) return commit
    }
    return this.queued(phrase, units) ?? this.order(units, text)
  }

  private directReply(units: Unit[], said: Phrase): Intent | undefined {
    const [unit] = units as [Unit]
    const judged = verdict(said)
    const delay = readDelay(said)
    const done = isDone(said)
    if (units.length > 1) {
      const pure = judged?.kind === 'approve' || judged?.kind === 'doubtful'
      return pure && units.some((u) => u.requests.length > 0) ? this.unclear('Approve one unit at a time.') : undefined
    }
    if (unit.requests.length === 1) {
      const reply = this.replyTo(unit, unit.requests[0]!, said)
      if (reply) return reply
    } else if (unit.requests.length > 1 && judged) {
      return this.unclear(`${unit.name} is waiting on ${unit.requests.length} things. Say "next" to go through them.`)
    }
    if (delay) return this.forLoopOf(unit, (loop) => this.snooze(loop, delay))
    if (done) return this.forLoopOf(unit, (loop) => this.close(loop))
    if (judged?.kind === 'approve' || (judged?.kind === 'deny' && !judged.reason)) {
      const waiting = this.snapshot.loops.some((loop) => loop.unitId === unit.id && loop.state === 'open' && loop.kind === 'reply')
      return waiting ? this.order([unit], said.text) : this.unclear(`${unit.name} is not waiting for a yes or no.`)
    }
    return undefined
  }

  private directSettings(units: Unit[], said: Phrase): Intent | undefined {
    const verb = said.match(/(?:switch|change|go|move|swap|set|enter|become|use|run|be|start|work)(?: (?:over|yourself|your))?/)
    const wanted = readSettings(verb ? this.dropLink(verb.rest) : said)
    if (!wanted) return undefined
    const { settings, rest } = wanted
    const clear = settings.explicit || (verb && (settings.engine || settings.config.model || said.match(/(?:switch|change|go|set)(?: over| yourself)? (?:to|into)/)))
    if (!clear) return undefined
    if (rest.length === 0) return this.configure(units, settings)
    return settings.engine && verb && (rest.match(/and|then/) || this.pausedBefore(rest)) ? this.configure(units, settings, rest) : undefined
  }

  /** "When you're done, …", "…, when you're done" and "queue …" wait for the running turn to end. */
  private queued(phrase: Phrase, units: Unit[]): Intent | undefined {
    const first = phrase.match(WHEN_DONE)
    if (first && first.rest.length > 0) return this.order(units, first.rest.match(/then/)?.rest.text ?? first.rest.text, { whenBusy: 'queue' })
    const queue = phrase.match(QUEUE)
    // "Next, …" and "then …"; without a pause "next" is part of the order ("next steps?").
    if (queue && queue.rest.length > 0 && (/^(?:queue|add)/.test(phrase.norm) ? phrase.words[queue.count - 1]!.pause || !/^queue (?:the|is|a|in|for|of)\b/.test(phrase.norm) : phrase.words[queue.count - 1]!.pause || phrase.match(/then/))) {
      return this.order(units, queue.rest.text, { whenBusy: 'queue' })
    }
    for (let i = Math.max(1, phrase.length - 6); i < phrase.length; i++) {
      if (phrase.after(i).is(WHEN_DONE)) return this.order(units, phrase.first(i).text.replace(/[\s,;:—–-]+$/, ''), { whenBusy: 'queue' })
    }
    return undefined
  }
}

/** Unit and city names worth telling the speech model about, the likeliest first. */
export function vocabulary({ snapshot, selectedUnitId }: InterpretContext): string[] {
  const units = [...snapshot.units].sort((a, b) => Number(b.id === selectedUnitId) - Number(a.id === selectedUnitId) || b.lastActivityAt - a.lastActivityAt)
  return [...new Set([...units.map((unit) => unit.name), ...snapshot.cities.map((city) => city.name)])].slice(0, 40)
}
