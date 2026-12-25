import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { SAMPLE_RATE } from './audio'
import { createController, DEFAULT_MODEL } from './controller'
import { MicrophoneError, type Recorder } from './recorder'
import type { Speaker } from './speaker'
import { asking, loop, permission, realm } from './testing'
import { SpeechModelError, type Transcriber } from './transcriber'
import type { Intent, InterpretContext, VoiceHost } from './types'

beforeEach(() => void vi.useFakeTimers())
afterEach(() => void vi.useRealTimers())

const tone = (level = 0.2, seconds = 1) => Float32Array.from({ length: seconds * SAMPLE_RATE }, (_, i) => level * Math.sin(i / 5))

const deferred = <T = void>() => {
  let resolve!: (value: T) => void
  let reject!: (error: Error) => void
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function bench(patch: { settings?: Partial<ReturnType<VoiceHost['settings']>>; context?: Partial<InterpretContext> } = {}) {
  const performed: Intent[] = []
  const settings = { speakLoops: false, rate: 1, model: 'test/model', readBackMs: 1500, ...patch.settings }
  let context: InterpretContext = { snapshot: realm(), selectedUnitId: 'euler', ...patch.context }
  const microphone = {
    audio: tone(), level: (_: number) => {}, lost: (_: MicrophoneError) => {}, starting: undefined as Promise<void> | undefined,
    start: vi.fn<Recorder['start']>(async ({ onLevel, onLost }) => {
      Object.assign(microphone, { level: onLevel, lost: onLost })
      await microphone.starting
    }),
    stop: vi.fn(async () => microphone.audio), discard: vi.fn(), dispose: vi.fn(),
  }
  const model = {
    progress: (_: number) => {}, heard: 'run the tests' as string | Promise<string>, loaded: Promise.resolve(),
    load: vi.fn<Transcriber['load']>((_, onProgress): Promise<void> => { model.progress = onProgress; return model.loaded }),
    transcribe: vi.fn<Transcriber['transcribe']>(async (): Promise<string> => model.heard), dispose: vi.fn(),
  }
  const speech = { said: [] as string[], changed: () => {}, speaking: false }
  const speaker: Speaker = {
    get speaking() { return speech.speaking },
    speak: (text) => { speech.said.push(text); speech.speaking = true; speech.changed() },
    stop: () => { if (speech.speaking) { speech.speaking = false; speech.changed() } },
    dispose: () => {},
  }
  const voice = createController(
    { context: () => context, settings: () => settings, perform: (intent) => performed.push(intent) },
    { recorder: microphone, transcriber: model, createSpeaker: (changed) => { speech.changed = changed; return speaker } },
  )
  const phases: string[] = []
  voice.subscribe(() => { const { phase } = voice.getState(); if (phases.at(-1) !== phase) phases.push(phase) })
  const flush = () => vi.advanceTimersByTimeAsync(0)
  return {
    voice, performed, microphone, model, speech, phases, settings, flush,
    state: () => voice.getState(),
    setContext: (next: Partial<InterpretContext>) => { context = { ...context, ...next } },
    async say(heard: string, ms = 1000) {
      model.heard = heard
      voice.press()
      await vi.advanceTimersByTimeAsync(ms)
      voice.release()
      await flush()
    },
  }
}

test('nothing is touched before the first press', () => {
  const { microphone, model } = bench()
  expect(microphone.start).not.toHaveBeenCalled()
  expect(model.load).not.toHaveBeenCalled()
})

describe('an order', () => {
  test('is read back, then sent', async () => {
    const b = bench()
    await b.say('Ada, run the tests')
    expect(b.phases).toEqual(['idle', 'listening', 'transcribing', 'confirming'].slice(b.phases[0] === 'idle' ? 0 : 1))
    expect(b.state()).toMatchObject({ phase: 'confirming', heard: 'Ada, run the tests', intent: { say: 'Tell Ada: run the tests' } })
    await vi.advanceTimersByTimeAsync(1499)
    expect(b.performed).toEqual([])
    await vi.advanceTimersByTimeAsync(1)
    expect(b.performed).toEqual([{ type: 'commands', say: 'Tell Ada: run the tests', commands: [{ type: 'unit.order', unitId: 'ada', text: 'run the tests', via: 'voice', whenBusy: 'steer' }] }])
    expect(b.state()).toMatchObject({ phase: 'idle', intent: undefined })
  })

  test('goes out at once on confirm, and only once', async () => {
    const b = bench()
    await b.say('Ada, run the tests')
    b.voice.confirm()
    b.voice.confirm()
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toHaveLength(1)
  })

  test('is dropped on cancel', async () => {
    const b = bench()
    await b.say('Ada, run the tests')
    b.voice.cancel()
    b.voice.confirm()
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toEqual([])
    expect(b.state().phase).toBe('idle')
  })

  test('is replaced by pressing again', async () => {
    const b = bench()
    await b.say('Ada, run the tests')
    await vi.advanceTimersByTimeAsync(1000)
    await b.say('Ada, run the linter')
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed.map((intent) => intent.say)).toEqual(['Tell Ada: run the linter'])
  })

  test('saying "cancel" replaces it with nothing', async () => {
    const b = bench()
    await b.say('Ada, run the tests')
    await b.say('cancel')
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toEqual([{ type: 'answer', say: 'Nothing sent.' }])
  })

  test('is spoken when loops are', async () => {
    const b = bench({ settings: { speakLoops: true } })
    await b.say('Ada, run the tests')
    expect(b.speech.said).toEqual(['Tell Ada: run the tests'])
  })
})

test('moving around and answers take effect at once, and answers are spoken', async () => {
  const b = bench()
  await b.say('go to Ada')
  expect(b.performed).toEqual([{ type: 'ui', action: { kind: 'select-unit', unitId: 'ada' }, say: 'Select Ada.' }])
  expect(b.speech.said).toEqual([])
  await b.say('how many are working')
  expect(b.performed[1]).toMatchObject({ type: 'answer' })
  expect(b.speech.said).toEqual(['2 units of 7 are working: Ada and Kepler.'])
  expect(b.state().phase).toBe('idle')
})

test('what is unclear changes nothing and says why', async () => {
  const b = bench({ context: { selectedUnitId: undefined } })
  await b.say('fix it')
  expect(b.performed).toEqual([expect.objectContaining({ type: 'unclear', heard: 'fix it' })])
  expect(b.state()).toMatchObject({ phase: 'idle', heard: 'fix it' })
})

describe('approvals', () => {
  const context = { snapshot: asking(permission()), focusedLoopId: 'asked' }

  test('count down like any other command', async () => {
    const b = bench({ context })
    await b.say('approve')
    expect(b.state().phase).toBe('confirming')
    await vi.advanceTimersByTimeAsync(1500)
    expect(b.performed[0]).toMatchObject({ commands: [{ type: 'unit.respond', requestId: 'p1', response: { optionId: 'once' } }] })
  })

  test('do not carry over to a loop that came into focus while speaking', async () => {
    const b = bench({ context: { snapshot: realm({ loops: [loop('report', 'kepler')] }), focusedLoopId: 'report-kepler' } })
    b.model.heard = 'approve'
    b.voice.press()
    await vi.advanceTimersByTimeAsync(500)
    b.setContext(context)
    b.voice.release()
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toEqual([expect.objectContaining({ type: 'unclear', say: expect.stringContaining('changed while you were speaking') })])
  })

  test('do not answer a request that is already gone', async () => {
    const b = bench({ context })
    b.model.heard = 'approve'
    b.voice.press()
    await vi.advanceTimersByTimeAsync(500)
    b.setContext({ snapshot: realm() })
    b.voice.release()
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toEqual([expect.objectContaining({ type: 'unclear' })])
  })
})

describe('recording', () => {
  test('a tap is ignored', async () => {
    const b = bench()
    await b.say('Ada, run the tests', 200)
    expect(b.model.transcribe).not.toHaveBeenCalled()
    expect(b.microphone.discard).toHaveBeenCalled()
    expect(b.state()).toMatchObject({ phase: 'idle', error: undefined })
  })

  test('ends by itself after a minute', async () => {
    const b = bench()
    b.model.heard = 'Ada, run the tests'
    b.voice.press()
    await vi.advanceTimersByTimeAsync(60_000)
    expect(b.state().phase).toBe('confirming')
    b.voice.release()
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toHaveLength(1)
  })

  test('key repeat does not start another', async () => {
    const b = bench()
    b.voice.press()
    b.voice.press()
    await b.flush()
    expect(b.microphone.start).toHaveBeenCalledTimes(1)
  })

  test('shows the level', async () => {
    const b = bench()
    b.voice.press()
    await b.flush()
    b.microphone.level(0.4)
    expect(b.state().level).toBe(0.4)
  })

  test('silence is nothing heard', async () => {
    const b = bench()
    b.microphone.audio = tone(0.001)
    await b.say('Thank you.')
    expect(b.model.transcribe).not.toHaveBeenCalled()
    expect(b.state()).toMatchObject({ phase: 'idle', error: 'I did not hear anything.' })
    b.microphone.audio = new Float32Array(SAMPLE_RATE)
    await b.say('')
    expect(b.state().error).toMatch(/microphone is silent/)
    b.microphone.audio = tone()
    await b.say('')
    expect(b.state().error).toBe('I did not hear anything.')
    expect(b.performed).toEqual([])
  })

  test('released before the microphone was ready', async () => {
    const b = bench()
    const starting = deferred()
    b.microphone.starting = starting.promise
    await b.say('Ada, run the tests', 800)
    expect(b.state()).toMatchObject({ phase: 'idle', error: expect.stringMatching(/still starting/) })
    starting.resolve()
    await b.flush()
    expect(b.state().phase).toBe('idle')
  })

  test.each(['Hexarch may not use the microphone.', 'No microphone was found.'])('%s', async (message) => {
    const b = bench()
    b.microphone.start.mockRejectedValueOnce(new MicrophoneError(message))
    b.voice.press()
    await b.flush()
    expect(b.state()).toMatchObject({ phase: 'unavailable', error: message })
    b.voice.release()
    expect(b.state().phase).toBe('unavailable')
    await b.say('Ada, run the tests')
    expect(b.state()).toMatchObject({ phase: 'confirming', error: undefined })
  })

  test('unplugged while listening', async () => {
    const b = bench()
    b.voice.press()
    await b.flush()
    b.microphone.lost(new MicrophoneError('The microphone was disconnected.'))
    b.voice.release()
    expect(b.state()).toMatchObject({ phase: 'unavailable', error: 'The microphone was disconnected.' })
  })

  test('cancelled while listening or transcribing', async () => {
    const b = bench()
    b.voice.press()
    await b.flush()
    b.voice.cancel()
    b.voice.release()
    await b.flush()
    expect(b.model.transcribe).not.toHaveBeenCalled()
    const slow = deferred<string>()
    b.model.heard = slow.promise
    b.voice.press()
    await vi.advanceTimersByTimeAsync(500)
    b.voice.release()
    await b.flush()
    expect(b.state().phase).toBe('transcribing')
    b.voice.cancel()
    slow.resolve('Ada, run the tests')
    await vi.advanceTimersByTimeAsync(5000)
    expect(b.performed).toEqual([])
    expect(b.state().phase).toBe('idle')
  })
})

describe('the speech model', () => {
  test('defaults when the setting is empty, and gets the names', async () => {
    const b = bench({ settings: { model: '' } })
    await b.say('Ada, run the tests')
    expect(b.model.load).toHaveBeenCalledWith(DEFAULT_MODEL, expect.any(Function))
    expect(b.model.transcribe.mock.calls[0]![1]).toEqual(expect.arrayContaining(['Euler', 'Ada', 'api-server']))
  })

  test('shows the download, and asks to repeat what was said long before it finished', async () => {
    const b = bench()
    const loading = deferred()
    b.model.loaded = loading.promise
    await b.say('Ada, run the tests')
    b.model.progress(0.5)
    expect(b.state()).toMatchObject({ phase: 'loading', progress: 0.5 })
    await vi.advanceTimersByTimeAsync(60_000)
    loading.resolve()
    await b.flush()
    expect(b.state()).toMatchObject({ phase: 'idle', progress: undefined, error: expect.stringMatching(/ready now/) })
    expect(b.model.transcribe).not.toHaveBeenCalled()
  })

  test('a short wait does not lose what was said', async () => {
    const b = bench()
    const loading = deferred()
    b.model.loaded = loading.promise
    await b.say('Ada, run the tests')
    await vi.advanceTimersByTimeAsync(3000)
    loading.resolve()
    await b.flush()
    expect(b.state().phase).toBe('confirming')
  })

  test('cancelling hides a download without stopping it', async () => {
    const b = bench()
    const loading = deferred()
    b.model.loaded = loading.promise
    await b.say('Ada, run the tests')
    b.voice.cancel()
    expect(b.state().phase).toBe('idle')
    expect(b.model.dispose).not.toHaveBeenCalled()
  })

  test.each(['offline', 'download', 'runtime'] as const)('%s: says so, and the next press tries again', async (kind) => {
    const b = bench()
    const failure = Promise.reject(new SpeechModelError(kind, 'details'))
    failure.catch(() => {})
    b.model.loaded = failure
    await b.say('Ada, run the tests')
    expect(b.state()).toMatchObject({ phase: 'idle', error: new SpeechModelError(kind, 'details').message })
    b.model.loaded = Promise.resolve()
    await b.say('Ada, run the tests')
    expect(b.model.load).toHaveBeenCalledTimes(2)
    expect(b.state()).toMatchObject({ phase: 'confirming', error: undefined })
  })

  test('a failed transcription', async () => {
    const b = bench()
    b.model.transcribe.mockRejectedValueOnce(new Error('GPU lost'))
    await b.say('Ada, run the tests')
    expect(b.state()).toMatchObject({ phase: 'idle', error: 'That could not be transcribed. Please say it again.' })
  })
})

describe('speaking', () => {
  test('stops the moment the key goes down, and is kept out of the recording', async () => {
    const b = bench()
    b.voice.speak('Ada needs approval')
    expect(b.state().speaking).toBe(true)
    b.voice.press()
    expect(b.state().speaking).toBe(false)
    expect(b.microphone.start.mock.calls[0]![0].preRoll).toBe(false)
    b.voice.speak('not now')
    expect(b.speech.said).toEqual(['Ada needs approval'])
  })
})

test('survives a host that is still loading', async () => {
  const b = bench()
  const voice = createController(
    { context: () => { throw new Error('loading') }, settings: () => b.settings, perform: () => { throw new Error('no') } },
    { recorder: b.microphone, transcriber: b.model, createSpeaker: () => ({ speak() {}, stop() {}, speaking: false, dispose() {} }) },
  )
  voice.press()
  await vi.advanceTimersByTimeAsync(500)
  voice.release()
  await b.flush()
  expect(voice.getState()).toMatchObject({ phase: 'idle', error: expect.stringMatching(/still loading/) })
})

test('dispose releases everything', async () => {
  const b = bench()
  await b.say('Ada, run the tests')
  b.voice.dispose()
  await vi.advanceTimersByTimeAsync(5000)
  expect(b.performed).toEqual([])
  for (const part of [b.microphone, b.model]) expect(part.dispose).toHaveBeenCalled()
})
