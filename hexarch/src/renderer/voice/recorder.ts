import workletUrl from './capture-worklet.js?url&no-inline'
import { concat, meter, rms, SAMPLE_RATE } from './audio'

/** Sound from before the key went down, so a word begun a moment early is not clipped. */
const PRE_ROLL_MS = 300
/** People let go of the key on the last syllable. */
const TAIL_MS = 160
/** The microphone stays open this long after use, which makes the next press instant and gives it a pre-roll. */
const WARM_MS = 20_000
const LEVEL_EVERY = 3

export class MicrophoneError extends Error {}

export interface Recorder {
  /** Resolves once sound is being recorded. `preRoll` false leaves out what came before the call. */
  start(options: { preRoll: boolean; onLevel(level: number): void; onLost(error: MicrophoneError): void }): Promise<void>
  /** Resolves with 16 kHz mono samples. */
  stop(): Promise<Float32Array>
  discard(): void
  dispose(): void
}

interface Microphone {
  stream: MediaStream
  context: AudioContext
}

export function createRecorder(): Recorder {
  let microphone: Microphone | undefined
  let opening: Promise<Microphone> | undefined
  let history: Float32Array[] = []
  let recording: { chunks: Float32Array[]; onLevel(level: number): void; onLost(error: MicrophoneError): void } | undefined
  let closeTimer: ReturnType<typeof setTimeout> | undefined
  let disposed = false
  /** Distinguishes a start that was given up on while the microphone was still opening. */
  let attempt = 0

  const close = () => {
    clearTimeout(closeTimer)
    microphone?.stream.getTracks().forEach((track) => track.stop())
    void microphone?.context.close().catch(() => {})
    microphone = undefined
    history = []
  }

  const rest = () => {
    recording = undefined
    clearTimeout(closeTimer)
    if (disposed) close()
    else closeTimer = setTimeout(close, WARM_MS)
  }

  const hear = (chunk: Float32Array) => {
    history.push(chunk)
    if (history.length * chunk.length > (PRE_ROLL_MS / 1000) * SAMPLE_RATE) history.shift()
    if (!recording) return
    recording.chunks.push(chunk)
    if (recording.chunks.length % LEVEL_EVERY === 0) recording.onLevel(meter(rms(chunk)))
  }

  const open = async (): Promise<Microphone> => {
    // macOS asks once per app, and only the main process can ask.
    if (window.hexarch?.requestMicrophone && !(await window.hexarch.requestMicrophone())) throw new MicrophoneError(BLOCKED)
    if (!navigator.mediaDevices) throw new MicrophoneError('The microphone cannot be used from this page.')
    const stream = await navigator.mediaDevices
      .getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .catch((error: unknown) => { throw explain(error) })
    // The context resamples whatever the device delivers.
    const context = new AudioContext({ sampleRate: SAMPLE_RATE, latencyHint: 'interactive' })
    try {
      await context.audioWorklet.addModule(workletUrl)
      const capture = new AudioWorkletNode(context, 'capture', { numberOfOutputs: 0, channelCount: 1, channelCountMode: 'explicit' })
      const flowing = new Promise<void>((resolve) => {
        capture.port.onmessage = ({ data }: MessageEvent<Float32Array>) => {
          resolve()
          hear(data)
        }
      })
      context.createMediaStreamSource(stream).connect(capture)
      await context.resume()
      await withTimeout(flowing, 4000, 'The microphone is not sending any sound. Check which input is selected in System Settings, Sound.')
      stream.getAudioTracks()[0]?.addEventListener('ended', () => {
        const lost = recording
        if (microphone?.stream === stream) close()
        recording = undefined
        lost?.onLost(new MicrophoneError('The microphone was disconnected.'))
      })
    } catch (error) {
      stream.getTracks().forEach((track) => track.stop())
      void context.close().catch(() => {})
      throw error instanceof MicrophoneError ? error : new MicrophoneError(`The microphone could not be started: ${error instanceof Error ? error.message : String(error)}`)
    }
    return { stream, context }
  }

  return {
    async start({ preRoll, onLevel, onLost }) {
      const mine = ++attempt
      clearTimeout(closeTimer)
      if (!microphone) {
        opening ??= open().finally(() => { opening = undefined })
        microphone = await opening
        if (mine !== attempt || disposed) return rest()
        history = []
      }
      recording = { chunks: preRoll ? [...history] : [], onLevel, onLost }
    },
    async stop() {
      const mine = attempt
      const current = recording
      if (!current) return new Float32Array()
      await new Promise((resolve) => setTimeout(resolve, TAIL_MS))
      if (mine === attempt) rest()
      return concat(current.chunks)
    },
    discard() {
      attempt++
      if (microphone) rest()
    },
    dispose() {
      disposed = true
      attempt++
      recording = undefined
      close()
    },
  }
}

const BLOCKED = 'Hexarch may not use the microphone. Allow it in System Settings, Privacy & Security, Microphone, then try again.'

function explain(error: unknown): MicrophoneError {
  const name = error instanceof DOMException ? error.name : ''
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError': return new MicrophoneError(BLOCKED)
    case 'NotFoundError':
    case 'OverconstrainedError': return new MicrophoneError('No microphone was found. Connect one and try again.')
    case 'NotReadableError':
    case 'AbortError': return new MicrophoneError('The microphone could not be opened. Another app may be using it.')
    default: return new MicrophoneError(`The microphone could not be opened: ${error instanceof Error ? error.message : String(error)}`)
  }
}

async function withTimeout(promise: Promise<void>, ms: number, message: string): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new MicrophoneError(message)), ms) })
  await Promise.race([promise, late]).finally(() => clearTimeout(timer))
}
