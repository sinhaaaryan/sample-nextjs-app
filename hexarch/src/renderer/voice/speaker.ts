import { speakable } from './speakable'

export interface Speaker {
  speak(text: string, options: { voiceName?: string; rate: number }): void
  stop(): void
  readonly speaking: boolean
  dispose(): void
}

/** The parts of a voice that matter for choosing one. */
export type VoiceInfo = Pick<SpeechSynthesisVoice, 'name' | 'lang' | 'localService' | 'default'>

/** macOS ships joke voices, and old ones that only sound like it. */
const NOVELTY = /^(?:albert|bad news|bahh|bells|boing|bubbles|cellos|deranged|good news|hysterical|jester|junior|organ|pipe organ|princess|ralph|superstar|trinoids|whisper|wobble|zarvox|fred|kathy|bruce|agnes|vicki|victoria|eddy|flo|grandma|grandpa|reed|rocko|sandy|shelley)\b/i
const GOOD = ['ava', 'zoe', 'evan', 'nathan', 'joelle', 'allison', 'samantha', 'tom', 'susan', 'serena', 'jamie', 'daniel', 'kate', 'karen', 'moira', 'tessa']

/** The voice asked for if it is installed, otherwise the best English one. */
export function chooseVoice<V extends VoiceInfo>(voices: readonly V[], wanted: string | undefined, language: string): V | undefined {
  const named = wanted && voices.find((voice) => voice.name === wanted)
  if (named) return named
  const score = ({ name, lang, localService, default: isDefault }: V): number => {
    if (!/^en\b/i.test(lang.replace('_', '-')) || NOVELTY.test(name)) return -1
    const known = GOOD.findIndex((good) => name.toLowerCase().startsWith(good))
    return (
      (/premium/i.test(name) ? 400 : /enhanced/i.test(name) ? 200 : /siri/i.test(name) ? 150 : 0) +
      (known >= 0 ? 60 - known : 0) + (lang.replace('_', '-').toLowerCase() === language.toLowerCase() ? 50 : 0) +
      // Others send the text to a server.
      (localService ? 100 : -500) + (isDefault ? 10 : 0)
    )
  }
  const [best] = voices.map((voice) => ({ voice, score: score(voice) })).filter((entry) => entry.score >= 0).sort((a, b) => b.score - a.score)
  return best?.voice
}

export function createSpeaker(onChange: () => void): Speaker {
  const synthesis = typeof speechSynthesis === 'undefined' ? undefined : speechSynthesis
  /** Stays referenced until it ends: Chromium drops the events of a collected utterance. */
  let current: SpeechSynthesisUtterance | undefined

  const finish = (utterance?: SpeechSynthesisUtterance) => {
    if (!current || (utterance && utterance !== current)) return
    current = undefined
    onChange()
  }

  const stop = () => {
    if (!current) return
    synthesis?.cancel()
    finish()
  }

  return {
    get speaking() {
      return current !== undefined
    },
    speak(text, { voiceName, rate }) {
      stop()
      const words = speakable(text)
      if (!synthesis || !words) return
      const utterance = new SpeechSynthesisUtterance(words)
      const language = navigator.language.startsWith('en') ? navigator.language : 'en-US'
      const voice = chooseVoice(synthesis.getVoices(), voiceName, language)
      if (voice) utterance.voice = voice
      utterance.lang = voice?.lang ?? language
      utterance.rate = Math.min(3, Math.max(0.5, rate || 1))
      utterance.onend = utterance.onerror = () => finish(utterance)
      current = utterance
      synthesis.speak(utterance)
      onChange()
    },
    stop,
    dispose: stop,
  }
}
