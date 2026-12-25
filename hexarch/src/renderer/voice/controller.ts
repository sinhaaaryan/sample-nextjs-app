import type { RealmCommand } from '@shared/commands'
import { loudness } from './audio'
import { interpret, vocabulary } from './interpret'
import type { Recorder } from './recorder'
import type { Speaker } from './speaker'
import type { Transcriber } from './transcriber'
import type { Intent, InterpretContext, VoiceController, VoiceHost, VoicePhase, VoiceState } from './types'

/** Used when the settings name no model. */
export const DEFAULT_MODEL = 'onnx-community/whisper-base.en'

const TAP_MS = 250
const MAX_RECORDING_MS = 60_000
/** Acting on something said longer ago than this would come as a surprise. */
const STALE_MS = 8_000

export interface VoiceParts {
  recorder: Recorder
  transcriber: Transcriber
  createSpeaker(onChange: () => void): Speaker
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

export function createController(host: VoiceHost, { recorder, transcriber, createSpeaker }: VoiceParts): VoiceController {
  const listeners = new Set<() => void>()
  let state: VoiceState = { phase: 'idle', level: 0, speaking: false }
  /** Counts presses and cancels. Work that belongs to an earlier one has no effect any more. */
  let round = 0
  let press: { at: number; context: InterpretContext | undefined; model: Promise<void>; recording: boolean } | undefined
  let capTimer: ReturnType<typeof setTimeout> | undefined
  let sendTimer: ReturnType<typeof setTimeout> | undefined
  let modelLoading = false
  let disposed = false

  const update = (patch: Partial<VoiceState>) => {
    if (disposed) return
    state = { ...state, ...patch }
    for (const listener of listeners) listener()
  }

  const speaker = createSpeaker(() => update({ speaking: speaker.speaking }))

  const say = (text: string) => {
    const { voiceName, rate } = host.settings()
    speaker.speak(text, { voiceName, rate })
  }

  const context = (): InterpretContext | undefined => {
    try {
      return host.context()
    } catch {
      return undefined
    }
  }

  /** Where to go when there is nothing to do: a download in progress stays visible. */
  const settle = (patch: Partial<VoiceState> = {}) => update({ phase: modelLoading ? 'loading' : 'idle', level: 0, intent: undefined, ...patch })

  const stopEverything = () => {
    round++
    press = undefined
    clearTimeout(capTimer)
    clearTimeout(sendTimer)
    speaker.stop()
  }

  const loadModel = (): Promise<void> => {
    modelLoading = true
    const promise = transcriber.load(host.settings().model || DEFAULT_MODEL, (progress) => update({ progress }))
    promise.then(
      () => {
        modelLoading = false
        update({ progress: undefined, ...(state.phase === 'loading' && { phase: 'idle' as VoicePhase }) })
      },
      (error: unknown) => {
        modelLoading = false
        // While recording, the failure shows once the key is released.
        update({ progress: undefined, ...(state.phase === 'loading' && { phase: 'idle' as VoicePhase, error: messageOf(error) }) })
      },
    )
    return promise
  }

  const startListening = () => {
    if (press || disposed) return
    const interrupted = speaker.speaking
    stopEverything()
    const mine = round
    update({ phase: state.phase === 'confirming' || state.phase === 'transcribing' ? 'idle' : state.phase, level: 0, heard: undefined, intent: undefined, error: undefined })
    const model = loadModel()
    const current = { at: Date.now(), context: context(), model, recording: false }
    press = current

    const fail = (error: unknown) => {
      if (mine !== round) return
      stopEverything()
      update({ phase: 'unavailable', level: 0, error: messageOf(error) })
    }
    recorder
      // The pre-roll would hold our own voice.
      .start({ preRoll: !interrupted, onLevel: (level) => { if (mine === round && press) update({ level }) }, onLost: fail })
      .then(() => {
        if (mine !== round || press !== current) return
        current.recording = true
        update({ phase: 'listening' })
        capTimer = setTimeout(stopListening, MAX_RECORDING_MS)
      }, fail)
  }

  const stopListening = () => {
    const current = press
    if (!current) return
    press = undefined
    clearTimeout(capTimer)
    const mine = round
    if (Date.now() - current.at < TAP_MS) {
      round++
      recorder.discard()
      return settle()
    }
    if (!current.recording) {
      round++
      recorder.discard()
      return settle({ error: 'The microphone was still starting. Hold the key, and speak once it says it is listening.' })
    }
    update({ phase: 'transcribing', level: 0 })
    understand(mine, current.context, current.model).catch((error: unknown) => {
      if (mine === round) settle({ error: messageOf(error) })
    })
  }

  const understand = async (mine: number, before: InterpretContext | undefined, model: Promise<void>) => {
    const releasedAt = Date.now()
    const audio = await recorder.stop()
    if (mine !== round) return
    const volume = loudness(audio)
    if (volume === 'dead') return settle({ error: 'The microphone is silent. Check that it is not muted and that the right one is selected.' })
    if (volume === 'quiet') return settle({ error: 'I did not hear anything.' })

    if (modelLoading) update({ phase: 'loading' })
    await model
    if (mine !== round) return
    if (Date.now() - releasedAt > STALE_MS) return settle({ error: 'The speech model is ready now. Hold the key and say that again.' })
    update({ phase: 'transcribing' })

    const names = before ? vocabulary(before) : []
    const text = await transcriber.transcribe(audio, names).catch(() => { throw new Error('That could not be transcribed. Please say it again.') })
    if (mine !== round) return
    if (!text) return settle({ error: 'I did not hear anything.' })
    const now = context()
    if (!now) return settle({ heard: text, error: 'Hexarch is still loading. Try again in a moment.' })
    act(text, before ?? now, now)
  }

  /**
   * "Approve" is about what was on screen when the user began to speak, so selection and focus are
   * taken from that moment, and only the state of the realm is current.
   */
  const act = (text: string, before: InterpretContext, now: InterpretContext) => {
    const moved = before.focusedLoopId !== now.focusedLoopId
    const intent = asVoice(interpret(text, { snapshot: now.snapshot, selectedUnitId: before.selectedUnitId, focusedLoopId: moved ? undefined : before.focusedLoopId }))
    if (intent.type === 'commands') {
      update({ phase: 'confirming', heard: text, intent })
      if (host.settings().speakLoops) say(intent.say)
      const wait = host.settings().readBackMs
      if (wait > 0) sendTimer = setTimeout(send, wait)
      else send()
      return
    }
    const shown: Intent = intent.type === 'unclear' && moved
      ? { ...intent, say: `What was in front of you changed while you were speaking. ${intent.say}` }
      : intent
    settle({ heard: text, intent: shown })
    host.perform(shown)
    if (shown.type !== 'ui') say(shown.say)
  }

  const send = () => {
    const { intent, phase } = state
    if (phase !== 'confirming' || !intent) return
    clearTimeout(sendTimer)
    settle()
    host.perform(intent)
  }

  return {
    getState: () => state,
    subscribe(listener) {
      listeners.add(listener)
      return () => void listeners.delete(listener)
    },
    press: startListening,
    release: () => { if (press) stopListening() },
    cancel() {
      stopEverything()
      recorder.discard()
      // Also hides a download, which goes on in the background.
      update({ phase: 'idle', level: 0, heard: undefined, intent: undefined, error: undefined })
    },
    confirm: send,
    speak: (text) => { if (!press) say(text) },
    dispose() {
      stopEverything()
      disposed = true
      listeners.clear()
      recorder.dispose()
      transcriber.dispose()
      speaker.dispose()
    },
  }
}

/** The grammar serves typed commands too, and marks orders as typed. */
function asVoice(intent: Intent): Intent {
  if (intent.type !== 'commands') return intent
  return { ...intent, commands: intent.commands.map((command): RealmCommand => ('via' in command ? { ...command, via: 'voice' } : command)) }
}
