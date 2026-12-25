import { type Phrase, toNumber } from './phrase'

/**
 * Finding names in what was heard. Speech recognition spells names the way they sound ("Oiler" for
 * Euler, "Dyke Straw" for Dijkstra), so names are compared by spelling and by sound.
 */

export interface Named {
  id: string
  name: string
}

/** How much the surrounding words suggest that a name is meant. */
export type Position =
  | 'directed' // "tell …", "ask …", "stop …"
  | 'vocative' // first and followed by a pause: "Ada, …"
  | 'bare' // first, but could as well be an ordinary word

export type NameMatch<T extends Named> =
  | { kind: 'found'; item: T; count: number; score: number }
  | { kind: 'ambiguous'; items: T[]; count: number; heard: string }
  /** Close to a name, but not close enough to act on. */
  | { kind: 'near'; item: T; count: number; heard: string }

const ACCEPT: Record<Position, number> = { directed: 0.66, vocative: 0.66, bare: 0.8 }
const NEAR = 0.5
/** Two names this close in score cannot be told apart. */
const MARGIN = 0.07

/** What Whisper makes of names whose spelling is far from their sound. */
const SOUNDS_LIKE: Record<string, string[]> = {
  ada: ['ida', 'aida', 'eda', 'adah', 'ayda', 'eta'],
  boudica: ['budica', 'boadicea', 'bodica'],
  curie: ['curry', 'cury', 'kyrie', 'query'],
  cyrus: ['sirus', 'cirrus', 'serious', 'virus'],
  dijkstra: ['dykstra', 'dikstra', 'dextra', 'dexter'],
  euler: ['oiler', 'oyler', 'boiler', 'ruler', 'eula'],
  fermi: ['firmy', 'furby', 'firmly'],
  hopper: ['hoper', 'hoppa'],
  hypatia: ['hypasia', 'hypatea', 'hypacia'],
  juana: ['wanna', 'huana', 'whanna'],
  kublai: ['kubla', 'coubly', 'cooblai'],
  leif: ['leaf', 'life', 'layf'],
  mendel: ['mental', 'mandel', 'mandal'],
  nobel: ['noble', 'nobell'],
  noether: ['nurture', 'nerter', 'nerther', 'nother', 'neither', 'norther'],
  nzinga: ['zinga', 'inzinga', 'enzinga'],
  rumi: ['roomy', 'roomie', 'rummy'],
  sejong: ['sejung', 'sayjong', 'sage'],
  turing: ['touring', 'during', 'tearing'],
  tycho: ['tyco', 'taiko', 'tico', 'psycho', 'tight'],
  xerxes: ['zerxes', 'zerksis', 'circses'],
  yaa: ['ya', 'yah'],
  zheng: ['jung', 'zhang', 'jeng', 'zang', 'chang', 'jang'],
}

/** Words of ordinary orders. One of these is only a name if it is one exactly, or is listed above. */
const COMMON = new Set((
  'a about above access across add adds adding after again against agent agents ago ahead aid all allow allowed almost alone along already also always am an and another any ' +
  'anyway api app apply approve are around as ask at audit auto away back backlog bad base be because been before begin behind being below best better between big ' +
  'both branch break brief bring bug build but by call can cancel case change changes check city clean clear close code codex claude cloud come commit complete confirm ' +
  'continue copy could cover create current cut data date day debug deep default delete deny deploy design did diff different dig do docs does doing don\'t done down draft drop during ' +
  'each early easy edit either else end engine enough error even ever every everybody everyone everything explain extra fail fast few file files find finish first fix ' +
  'flaky focus follow for force form format free from full further general get getting give go goes going gone good got great had half hand hang has have he hello help her here hey hi high him his hold ' +
  'home how i i\'d i\'ll i\'m idea if implement improve in index into investigate is issue it it\'s its job join just keep kill know large last later latest launch learn least leave less let ' +
  'let\'s like line lint list little log login long look loop lot low made mail main make many mark may maybe me mean merge message migrate mode model more most move much must my name near neither ' +
  'need never new next nice no none nope not note nothing now null odd of off okay ok old on once one only open option or order other our out over page park part pass pause ' +
  'perhaps pick plan play please point port post previous proceed project prove pull purge push put queue query quick quit quite ran read ready really rebase red redo refactor reject release remove ' +
  'rename repeat reply report request rerun reset rest restart retry return revert review rework rewrite right roll round run same save say see select send set settings she ship should show simple since ' +
  'skip small snooze so some soon sort spawn split squash stage start status stay step still stop store style such sure swap switch sync table take talk task tell terminal test tests than thank thanks that ' +
  'that\'s the their them then there these they thing think this those three through tidy till time to today together tomorrow too took top trace track trim try turn two type under undo unit units until up ' +
  'update upgrade us use user using very wait walk want was watch way we web well went were what what\'s when where which while who whole why will wire with without word work working works would wrap write ' +
  'wrong yeah yep yes yet you your'
).split(' '))

const fold = (text: string): string => text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

/** Letters and digits only, with number words as digits: "Ada Two" and "ada-2" are the same. */
export const squash = (text: string): string =>
  fold(text).split(/[^a-z0-9]+/).filter(Boolean).map((part) => { const n = part.length > 2 ? toNumber(part) : undefined; return n === undefined ? part : String(n) }).join('')

/** A rough sound: consonants in order, with spellings of the same sound merged and vowels dropped. */
export function soundOf(text: string): string {
  const consonants = squash(text)
    .replace(/ij/g, 'i').replace(/^x/, 's').replace(/^(kn|gn|pn)/, 'n').replace(/^wr/, 'r').replace(/^ts/, 's')
    .replace(/tch/g, 'C').replace(/sch|sh|ch/g, 'C').replace(/ph/g, 'f').replace(/th/g, 'T').replace(/gh/g, '').replace(/ck/g, 'k').replace(/dg/g, 'j')
    .replace(/c(?=[eiy])/g, 's').replace(/[cq]/g, 'k').replace(/x/g, 'ks').replace(/z/g, 's')
  const lead = /^[aeiouy]/.test(consonants) ? 'a' : ''
  return (lead + consonants.replace(/(?<!^)h/g, '').replace(/[aeiouyw]/g, '')).replace(/(.)\1+/g, '$1')
}

/** Voiced and unvoiced pairs merged, which is what a noisy room does to them. */
const mutter = (sound: string): string => sound.replace(/[dT]/g, 't').replace(/b/g, 'p').replace(/g/g, 'k').replace(/v/g, 'f').replace(/j/g, 'C').replace(/(.)\1+/g, '$1')

export function similarity(a: string, b: string): number {
  if (a === b) return 1
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) {
      next.push(Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1)))
    }
    row = next
  }
  return 1 - row[b.length]! / Math.max(a.length, b.length, 1)
}

/** 0..1, where 1 is the same name apart from spacing, case and punctuation. */
export function nameScore(heard: string, name: string): number {
  const a = squash(heard)
  const b = squash(name)
  if (!a || !b) return 0
  if (a === b) return 1
  // "Ada 2" and "Ada 3" are close in every way that is measured below, and different units.
  if (a.replace(/\D/g, '') !== b.replace(/\D/g, '')) return 0
  if (SOUNDS_LIKE[b]?.includes(a)) return 0.9
  const spelled = similarity(a, b)
  const [soundA, soundB] = [soundOf(heard), soundOf(name)]
  if (soundA === soundB) return 0.7 + 0.25 * spelled
  if (mutter(soundA) === mutter(soundB) && spelled >= 0.4) return 0.6 + 0.25 * spelled
  return spelled
}

function scoreAt(phrase: Phrase, count: number, name: string, position: Position): number {
  const words = phrase.words.slice(0, count)
  // A pause inside means two things were said.
  if (words.slice(0, -1).some((word) => word.pause)) return 0
  const heard = words.map((word) => word.norm).join(' ')
  const owner = heard.replace(/'s$/, '')
  const score = Math.max(nameScore(heard, name), nameScore(owner, name))
  if (score === 1) return 1
  const listed = SOUNDS_LIKE[squash(name)]?.includes(squash(owner)) ?? false
  const ordinary = words.every((word) => COMMON.has(word.norm))
  if (ordinary && !(position === 'directed' && (listed || count > 1))) return 0
  if (listed && position === 'bare') return ordinary ? 0 : score
  // Swallowing an ordinary word needs a better reason than a rough likeness.
  if (count > 1 && words.some((word) => COMMON.has(word.norm)) && position !== 'directed') return 0
  // Short names are one letter away from too many words.
  if (squash(name).length <= 3 && similarity(squash(owner), squash(name)) < 0.6 && !listed) return score >= NEAR ? NEAR : 0
  return score
}

/** Reads a name off the start of the phrase. */
export function matchName<T extends Named>(phrase: Phrase, items: readonly T[], position: Position): NameMatch<T> | undefined {
  if (phrase.length === 0) return undefined
  const scored = items.flatMap((item) => {
    const longest = Math.min(phrase.length, item.name.split(/[^\p{L}\p{N}]+/u).filter(Boolean).length + 2, 6)
    const best = { item, count: 0, score: 0 }
    for (let count = 1; count <= longest; count++) {
      const score = scoreAt(phrase, count, item.name, position)
      if (score > best.score) Object.assign(best, { count, score })
    }
    return best.score >= NEAR ? [best] : []
  })
  // Among exact matches the longest wins: "Ada 2" over "Ada".
  scored.sort((a, b) => b.score - a.score || b.count - a.count)
  const [top, second] = scored
  if (!top) return undefined
  const heard = phrase.first(top.count).text.replace(/[^\p{L}\p{N}]+$/u, '')
  if (top.score < ACCEPT[position]) return position === 'bare' ? undefined : { kind: 'near', item: top.item, count: top.count, heard }
  if (second && top.score < 1 && top.score - second.score < MARGIN) {
    return { kind: 'ambiguous', items: scored.filter((s) => top.score - s.score < MARGIN).map((s) => s.item), count: top.count, heard }
  }
  return { kind: 'found', ...top }
}

/**
 * Reads a city off the start of the phrase. Project names are often long, so distinctive words of one
 * are enough: "the sample app" for sample-nextjs-app.
 */
export function matchCity<T extends Named>(phrase: Phrase, cities: readonly T[], position: Position): NameMatch<T> | undefined {
  const article = phrase.match(/the|my|our/)
  const start = article && phrase.length > 1 ? article.rest : phrase
  const skipped = phrase.length - start.length
  const direct = matchName(start, cities, position)
  if (direct?.kind === 'found' || direct?.kind === 'ambiguous') return { ...direct, count: direct.count + skipped }
  for (let count = Math.min(4, start.length); count >= 1; count--) {
    const words = start.words.slice(0, count).map((word) => squash(word.norm))
    if (words.every((word) => word.length < 3)) continue
    const partial = cities.filter((city) => {
      const parts = city.name.split(/[^\p{L}\p{N}]+/u).map(squash).filter(Boolean)
      return parts.length > 1 && words.every((word) => parts.includes(word))
    })
    if (partial.length === 1) return { kind: 'found', item: partial[0]!, count: count + skipped, score: 0.8 }
    if (partial.length > 1) return { kind: 'ambiguous', items: partial, count: count + skipped, heard: start.first(count).text }
  }
  return direct && { ...direct, count: direct.count + skipped }
}
