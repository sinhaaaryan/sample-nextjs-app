import type { EngineId, Stance, UnitConfig } from '@shared/types'
import type { Phrase } from './phrase'

/** What a phrase such as "Codex with high effort in plan mode and carry on" asks for. */
export interface Settings {
  engine?: EngineId
  config: Partial<UnitConfig>
  carryOn: boolean
  /** Said with a word like "mode" or "effort", so it cannot be an ordinary order. */
  explicit: boolean
}

/** "Claude" and "Codex" are not dictionary words, so recognition tends to replace them. */
export const CLAUDE = "claude(?: code)?|claud|clod|clawed|clawd|cloud(?: code)?|claude's"
export const CODEX = 'codex|codecs|kodex|codec|codax|code x|code ex|co-dex'

const STANCES: [RegExp, Stance, explicit: boolean][] = [
  [/(?:full|total|complete) access(?: mode)?/, 'full', true],
  [/(?:plan|planning|plan only|read only|read-only)(?: mode| stance)|read[ -]only/, 'plan', true],
  [/(?:ask|asking|ask first|ask before edits|manual|default)(?: mode| stance)|ask first|ask before edits/, 'ask', true],
  [/(?:edit|edits|editing|accept edits|auto edit|auto accept|auto-accept)(?: mode| stance)|accept edits|edit freely/, 'edits', true],
  [/(?:auto|automatic|autopilot)(?: mode| stance)/, 'auto', true],
  [/plan/, 'plan', false],
  [/ask/, 'ask', false],
  [/edits/, 'edits', false],
  [/auto/, 'auto', false],
]

const EFFORT = /(?:(?:to|at|on|with) )?(?:(minimal|low|medium|high|extra high|x high|x-high|xhigh|max|maximum) (?:reasoning )?(?:effort|reasoning|thinking)|(?:effort|reasoning|thinking)(?: (?:to|at|level))? (minimal|low|medium|high|extra high|x high|x-high|xhigh|max|maximum))/
const CLAUDE_MODEL = /(claude )?(opus|sonnet|haiku|fable)(?: model)?/
const GPT_MODEL = /(?:gpt|g p t|chat gpt)[ -]?(\d+(?:\.\d+)?(?: point \d+)?)((?:[ -](?:codex|codecs|mini|nano|max|pro))*)(?: model)?/
const CARRY_ON = /(?:and |then |and then )?(?:carry on|carryon|carry-on|keep going|continue|go on|keep working|pick up where (?:it|he|she|they) left off|resume)(?: working| from there| with (?:it|that|this))?/
const JOIN = /and|with|in|on|to|at|using|then|the|a|its|model|engine/

const EFFORTS: Record<string, string> = { 'extra high': 'xhigh', 'x high': 'xhigh', 'x-high': 'xhigh', maximum: 'max' }

/** Reads settings from the start of the phrase. `rest` is empty when the phrase says nothing else. */
export function readSettings(phrase: Phrase): { settings: Settings; rest: Phrase } | undefined {
  const settings: Settings = { config: {}, carryOn: false, explicit: false }
  let rest = phrase
  let settled = phrase
  let found = false
  const take = (next: Phrase) => { rest = next; settled = next; found = true }

  while (rest.length > 0) {
    const effort: ReturnType<Phrase['match']> = rest.match(EFFORT)
    if (effort) {
      const level = (effort.groups[0] ?? effort.groups[1])!
      settings.config.effort = EFFORTS[level] ?? level
      settings.explicit = true
      take(effort.rest)
      continue
    }
    const stance = settings.config.stance === undefined && STANCES.find(([pattern]) => rest.match(pattern))
    if (stance) {
      const [pattern, id, explicit] = stance
      settings.config.stance = id
      settings.explicit ||= explicit
      take(rest.match(pattern)!.rest)
      continue
    }
    const gpt = rest.match(GPT_MODEL)
    if (gpt) {
      const variant = (gpt.groups[1] ?? '').replace(/codecs/g, 'codex').trim().replace(/ /g, '-')
      settings.config.model = `gpt-${gpt.groups[0]!.replace(' point ', '.')}${variant && `-${variant}`}`
      take(gpt.rest)
      continue
    }
    const claude = rest.match(CLAUDE_MODEL)
    if (claude) {
      settings.config.model = claude.groups[1]!
      if (claude.groups[0]) settings.engine ??= 'claude'
      take(claude.rest)
      continue
    }
    const engine = settings.engine === undefined && (rest.match(new RegExp(CLAUDE)) ? 'claude' : rest.match(new RegExp(CODEX)) ? 'codex' : undefined)
    if (engine) {
      settings.engine = engine
      take(rest.match(new RegExp(engine === 'claude' ? CLAUDE : CODEX))!.rest)
      continue
    }
    const carryOn: ReturnType<Phrase['match']> = found ? rest.match(CARRY_ON) : undefined
    if (carryOn) {
      settings.carryOn = true
      take(carryOn.rest)
      continue
    }
    const join = rest.match(JOIN)
    if (!join) break
    rest = join.rest
  }
  return found ? { settings, rest: settled } : undefined
}
