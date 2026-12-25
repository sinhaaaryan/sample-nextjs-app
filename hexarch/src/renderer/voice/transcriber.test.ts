import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createTranscriber, GPU_HEAR_MS, GPU_START_MS } from './transcriber'
import type { FromWorker, ToWorker } from './worker-protocol'

beforeEach(() => { vi.useFakeTimers(); vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() })

class FakeWorker {
  sent: ToWorker[] = []
  terminated = false
  onmessage?: (event: { data: FromWorker }) => void
  onerror?: (event: { message: string }) => void
  postMessage(message: ToWorker) { this.sent.push(message) }
  terminate() { this.terminated = true }
  say(...messages: FromWorker[]) { for (const data of messages) this.onmessage?.({ data }) }
  get lastId() { return (this.sent.at(-1) as { id: number }).id }
}

function bench() {
  const workers: FakeWorker[] = []
  const transcriber = createTranscriber(() => {
    const worker = new FakeWorker()
    workers.push(worker)
    return worker as unknown as Worker
  })
  return { workers, transcriber, load: () => transcriber.load('m', () => {}) }
}

const audio = new Float32Array([1, 2, 3])
const flush = () => vi.advanceTimersByTimeAsync(0)
const gpu = { type: 'ready', device: 'webgpu' } as const
const cpu = { type: 'ready', device: 'wasm' } as const

async function onGpu() {
  const b = bench()
  const loaded = b.load()
  b.workers[0]!.say({ type: 'starting', device: 'webgpu' }, gpu)
  await loaded
  return b
}

describe('falling back from the GPU', () => {
  test('when it cannot start', async () => {
    const { workers, load } = bench()
    const loaded = load()
    expect(workers[0]!.sent[0]).toMatchObject({ type: 'load', avoidGpu: false })
    workers[0]!.say({ type: 'starting', device: 'webgpu' }, { type: 'load-failed', device: 'webgpu', kind: 'download', message: 'no shader' })
    expect(workers[0]!.terminated).toBe(true)
    expect(workers[1]!.sent[0]).toMatchObject({ type: 'load', avoidGpu: true })
    workers[1]!.say({ type: 'starting', device: 'wasm' }, cpu)
    await expect(loaded).resolves.toBeUndefined()
  })

  test('when it hangs while starting, but not while the model is still downloading', async () => {
    const { workers, load } = bench()
    const loaded = load()
    workers[0]!.say({ type: 'starting', device: 'webgpu' }, { type: 'progress', value: 0.1 })
    await vi.advanceTimersByTimeAsync(GPU_START_MS * 10)
    expect(workers).toHaveLength(1)
    workers[0]!.say({ type: 'progress', value: 1 })
    await vi.advanceTimersByTimeAsync(GPU_START_MS)
    expect(workers).toHaveLength(2)
    workers[1]!.say(cpu)
    await expect(loaded).resolves.toBeUndefined()
  })

  test.each([
    ['fails', async (worker: FakeWorker) => worker.say({ type: 'text-failed', id: worker.lastId, message: 'device lost' })],
    ['takes too long', () => vi.advanceTimersByTimeAsync(GPU_HEAR_MS)],
  ])('when the first transcription %s, without losing what was said', async (_, trouble) => {
    const { workers, transcriber, load } = await onGpu()
    const text = transcriber.transcribe(audio, ['Ada'])
    await trouble(workers[0]!)
    expect(workers[0]!.terminated).toBe(true)
    workers[1]!.say(cpu)
    await flush()
    expect(workers[1]!.sent[1]).toMatchObject({ type: 'transcribe', audio, names: ['Ada'] })
    // The CPU may take its time.
    await vi.advanceTimersByTimeAsync(GPU_HEAR_MS * 3)
    workers[1]!.say({ type: 'text', id: workers[1]!.lastId, text: 'Ada, stop' })
    await expect(text).resolves.toBe('Ada, stop')
    await load()
    expect(workers).toHaveLength(2)
  })

  test('says so when the CPU fails too, and can be retried', async () => {
    const { workers, transcriber, load } = await onGpu()
    const text = transcriber.transcribe(audio, [])
    text.catch(() => {})
    workers[0]!.say({ type: 'text-failed', id: workers[0]!.lastId, message: 'device lost' })
    workers[1]!.say({ type: 'load-failed', device: 'wasm', kind: 'runtime', message: 'out of memory' })
    await expect(text).rejects.toThrow('out of memory')
    void load()
    expect(workers).toHaveLength(3)
    expect(workers[2]!.sent[0]).toMatchObject({ avoidGpu: true })
  })
})

test('a GPU that answers in time is kept', async () => {
  const { workers, transcriber } = await onGpu()
  const text = transcriber.transcribe(audio, [])
  workers[0]!.say({ type: 'text', id: workers[0]!.lastId, text: 'next' })
  await expect(text).resolves.toBe('next')
  await vi.advanceTimersByTimeAsync(GPU_START_MS * 2)
  expect(workers).toHaveLength(1)
})

test.each(['offline', 'download'] as const)('%s is reported, and the next load starts over', async (kind) => {
  const { workers, load } = bench()
  const loaded = load()
  workers[0]!.say({ type: 'load-failed', device: 'wasm', kind, message: '' })
  await expect(loaded).rejects.toMatchObject({ kind })
  await flush()
  void load()
  expect(workers).toHaveLength(2)
})

test('another model replaces the worker', async () => {
  const { workers, transcriber } = await onGpu()
  void transcriber.load('other', () => {})
  expect(workers[0]!.terminated).toBe(true)
  expect(workers[1]!.sent[0]).toMatchObject({ model: 'other' })
})
