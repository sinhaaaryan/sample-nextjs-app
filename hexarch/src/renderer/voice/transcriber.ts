import type { Device, FromWorker, ToWorker } from './worker-protocol'

export class SpeechModelError extends Error {
  constructor(readonly kind: 'offline' | 'download' | 'runtime', detail: string) {
    super(
      kind === 'offline' ? 'The speech model has not been downloaded yet, and you are offline. Connect once; after that voice works without internet.'
      : kind === 'download' ? 'The speech model could not be downloaded. Check your connection, then hold the key again to retry.'
      : `Speech recognition could not start: ${detail}. Hold the key again to retry.`,
    )
  }
}

export interface Transcriber {
  /** Resolves once the model can be used. Calling it again returns the same attempt, or a new one after a failure. */
  load(model: string, onProgress: (value: number) => void): Promise<void>
  /** Resolves to '' when nothing was said. */
  transcribe(audio: Float32Array, names: string[]): Promise<string>
  dispose(): void
}

/** A GPU that needs longer than this is not working: a driver can hang without ever reporting an error. */
export const GPU_START_MS = 20_000
export const GPU_HEAR_MS = 8_000

interface Attempt {
  model: string
  promise: Promise<void>
}

interface Task {
  audio: Float32Array
  names: string[]
  resolve(text: string): void
  reject(error: Error): void
  timer?: ReturnType<typeof setTimeout>
}

const startWorker = (): Worker => new Worker(new URL('./speech.worker.ts', import.meta.url), { type: 'module', name: 'speech' })

/**
 * Runs the speech worker on the GPU, and on the CPU instead as soon as the GPU fails or stalls, be it
 * while starting or later on. What was being transcribed is then transcribed again, not lost.
 */
export function createTranscriber(spawn: () => Worker = startWorker): Transcriber {
  let worker: Worker | undefined
  let loading: Attempt | undefined
  let device: Device | undefined
  let avoidGpu = false
  let watchdog: ReturnType<typeof setTimeout> | undefined
  let progress: (value: number) => void = () => {}
  let nextId = 1
  const tasks = new Map<number, Task>()

  const stopWorker = () => {
    clearTimeout(watchdog)
    for (const task of tasks.values()) clearTimeout(task.timer)
    worker?.terminate()
    worker = undefined
    device = undefined
  }

  const shutDown = (reason: Error) => {
    stopWorker()
    loading = undefined
    for (const task of tasks.values()) task.reject(reason)
    tasks.clear()
  }

  const send = (id: number, task: Task) => {
    // The audio is copied, not handed over, in case it is needed again.
    worker?.postMessage({ type: 'transcribe', id, audio: task.audio, names: task.names } satisfies ToWorker)
    if (device === 'webgpu') task.timer = setTimeout(() => abandonGpu('it took too long to transcribe'), GPU_HEAR_MS)
  }

  const abandonGpu = (why: string) => {
    relaunch(why, loading!.model).then(
      () => { for (const [id, task] of tasks) send(id, task) },
      // Whoever is waiting for the model or a text hears of it from here.
      (error: Error) => shutDown(error),
    )
  }

  /** One worker, from start to ready. Falling back while loading settles the same promise. */
  const launch = (model: string): Promise<void> => {
    const current = spawn()
    worker = current
    const { promise, resolve, reject } = Promise.withResolvers<void>()
    const retry = (why: string) => void relaunch(why, model).then(resolve, reject)
    const watch = () => {
      clearTimeout(watchdog)
      if (device === 'webgpu') watchdog = setTimeout(() => retry('it took too long to start'), GPU_START_MS)
    }
    current.onerror = (event) => {
      if (worker !== current) return
      reject(new SpeechModelError('runtime', event.message || 'the speech worker failed to load'))
    }
    current.onmessage = ({ data }: MessageEvent<FromWorker>) => {
      if (worker !== current) return
      switch (data.type) {
        case 'starting':
          device = data.device
          return watch()
        case 'progress':
          // Downloading takes as long as it takes.
          clearTimeout(watchdog)
          if (data.value >= 1) watch()
          return progress(data.value)
        case 'ready':
          clearTimeout(watchdog)
          device = data.device
          // A model of a hundred megabytes should not be the first thing to go when the disk fills up.
          void globalThis.navigator?.storage?.persist?.().catch(() => false)
          return resolve()
        case 'load-failed':
          if (data.device === 'webgpu') return retry(data.message)
          return reject(new SpeechModelError(data.kind, data.message))
        case 'text': {
          const task = tasks.get(data.id)
          clearTimeout(task?.timer)
          tasks.delete(data.id)
          return task?.resolve(data.text)
        }
        case 'text-failed': {
          if (device === 'webgpu') return abandonGpu(data.message)
          tasks.get(data.id)?.reject(new Error(data.message))
          tasks.delete(data.id)
        }
      }
    }
    current.postMessage({ type: 'load', model, avoidGpu } satisfies ToWorker)
    return promise
  }

  const relaunch = (why: string, model: string): Promise<void> => {
    console.warn(`Speech recognition is moving from the GPU to the CPU: ${why}`)
    avoidGpu = true
    stopWorker()
    return launch(model)
  }

  return {
    load(model, onProgress) {
      progress = onProgress
      if (loading?.model !== model) {
        shutDown(new Error('The speech model was changed.'))
        const attempt: Attempt = { model, promise: launch(model) }
        loading = attempt
        // The next call starts over.
        attempt.promise.catch((error: Error) => { if (loading === attempt) shutDown(error) })
      }
      return loading.promise
    },
    transcribe(audio, names) {
      if (!worker) return Promise.reject(new Error('The speech model is not loaded.'))
      return new Promise((resolve, reject) => {
        const id = nextId++
        const task: Task = { audio, names, resolve, reject }
        tasks.set(id, task)
        send(id, task)
      })
    },
    dispose: () => shutDown(new Error('Voice control was shut down.')),
  }
}
