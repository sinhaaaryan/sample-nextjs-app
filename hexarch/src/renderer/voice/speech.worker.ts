import {
  AutoModelForSpeechSeq2Seq, AutoProcessor, env, LogitsProcessor, LogitsProcessorList, Tensor,
  type PreTrainedModel, type Processor, type ProgressInfo,
} from '@huggingface/transformers'
import wasmModule from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.mjs?url&no-inline'
import wasmBinary from 'onnxruntime-web/ort-wasm-simd-threaded.asyncify.wasm?url'
import { SAMPLE_RATE, windows } from './audio'
import { cleanTranscript, type Confidence } from './transcript'
import type { Device, FromWorker, ToWorker } from './worker-protocol'

/** Runs Whisper off the main thread, so the map keeps moving while it works. */

const post = (message: FromWorker) => self.postMessage(message)

/** The library otherwise fetches its runtime from a CDN and runs it from a blob: URL, neither of which our CSP allows. */
const wasm = env.backends.onnx.wasm!
wasm.wasmPaths = { mjs: new URL(wasmModule, self.location.href).href, wasm: new URL(wasmBinary, self.location.href).href }
wasm.numThreads = self.crossOriginIsolated ? Math.min(4, Math.max(1, navigator.hardwareConcurrency >> 1)) : 1
env.useWasmCache = false

let network = false
// Models come from the cache or from Hugging Face. The library also looks on our own origin, where the
// dev server would answer with a page instead of "not found".
env.allowLocalModels = true
env.fetch = async (input: string | URL, init?: RequestInit) =>
  network && String(input).startsWith('https://') ? fetch(input, init) : new Response(null, { status: 404 })



interface Whisper {
  device: Device
  processor: Processor
  model: PreTrainedModel
  /** Token ids that open the answer, and the one that stands for "no speech". */
  start: number[]
  startOfText: number
  startOfPrevious: number
  noSpeech: number
}

let whisper: Whisper | undefined

/** The same 4-bit files run on both devices, so falling back from the GPU needs no second download. */
const DTYPE = { encoder_model: 'q4', decoder_model_merged: 'q4' } as const

async function load(id: string, device: Device): Promise<Whisper> {
  const open = async (progress_callback?: (info: ProgressInfo) => void): Promise<Whisper> => {
    const options = { local_files_only: !network }
    const [processor, model] = await Promise.all([
      AutoProcessor.from_pretrained(id, options),
      AutoModelForSpeechSeq2Seq.from_pretrained(id, { ...options, dtype: DTYPE, device, progress_callback }),
    ])
    const startOfText = tokenOf(processor, '<|startoftranscript|>')
    const generation = model.generation_config as unknown as { is_multilingual?: boolean; no_timestamps_token_id: number }
    const language = generation.is_multilingual === false ? [] : [tokenOf(processor, '<|en|>'), tokenOf(processor, '<|transcribe|>')]
    return {
      device, processor, model,
      startOfText,
      startOfPrevious: tokenOf(processor, '<|startofprev|>'),
      start: [startOfText, ...language, generation.no_timestamps_token_id],
      // Always the token before <|notimestamps|>, though it goes by different names.
      noSpeech: generation.no_timestamps_token_id - 1,
    }
  }
  network = false
  post({ type: 'starting', device })
  try {
    return await open()
  } catch {
    // Not downloaded yet, or only in part.
  }
  if (!navigator.onLine) throw new Failure('offline', 'offline')
  network = true
  let done = 0
  try {
    return await open((info) => {
      // Totals grow as file sizes become known, which would make the bar jump back.
      if (info.status !== 'progress_total' || (info.progress < 100 && info.progress / 100 < done + 0.005)) return
      done = info.progress / 100
      post({ type: 'progress', value: done })
    })
  } catch (error) {
    throw new Failure('download', messageOf(error))
  } finally {
    network = false
  }
}

const tokenOf = (processor: Processor, token: string): number => {
  const ids = processor.tokenizer!.encode(token, { add_special_tokens: false })
  if (ids.length !== 1) throw new Failure('runtime', `This is not a Whisper model: it has no ${token}.`)
  return ids[0]!
}

class Failure extends Error {
  constructor(readonly kind: Extract<FromWorker, { type: 'load-failed' }>['kind'], message: string) {
    super(message)
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

/** A damaged cache costs a download each time; without this check it would cost voice altogether. */
async function cacheWorks(): Promise<boolean> {
  try {
    await (await caches.open(env.cacheKey)).match('https://huggingface.co/')
    return true
  } catch (error) {
    console.warn('The speech model cannot be kept for later:', messageOf(error))
    return false
  }
}

async function hasGpu(): Promise<boolean> {
  try {
    return !!(await navigator.gpu?.requestAdapter())
  } catch {
    return false
  }
}

/** Adds up how likely the chosen words were. Greedy decoding always takes the likeliest one. */
class Certainty extends LogitsProcessor {
  private sum = 0
  private steps = 0

  override _call(_ids: bigint[][], logits: Tensor): Tensor {
    this.sum += Math.log(probability(logits.data as Float32Array))
    this.steps++
    return logits
  }

  get mean(): number {
    return this.steps ? this.sum / this.steps : -Infinity
  }
}

/** Of one token among `logits`, or of the likeliest. */
function probability(logits: Float32Array, token?: number): number {
  let top = -Infinity
  for (const value of logits) if (value > top) top = value
  let total = 0
  for (const value of logits) total += Math.exp(value - top)
  return Math.exp((token === undefined ? top : logits[token]!) - top) / total
}

/** A long prompt is nothing to a GPU, but costs the CPU about a second. */
const PROMPT_TOKENS: Record<Device, number> = { webgpu: 110, wasm: 50 }

/**
 * Whisper continues in the spelling of the text before, so names it has just "heard" come out right.
 * No command words here: given noise, the model repeats what it was prompted with, and it must never
 * imagine "end turn" or "approve".
 */
function promptFor({ device, processor, startOfPrevious }: Whisper, names: readonly string[]): number[] {
  const encode = (text: string): number[] => processor.tokenizer!.encode(text, { add_special_tokens: false })
  const tokens = encode(' Claude and Codex agents work on code, tests and pull requests. Their names:')
  names.forEach((name, i) => {
    const next = encode(`${i ? ',' : ''} ${name}`)
    if (tokens.length + next.length < PROMPT_TOKENS[device]) tokens.push(...next)
  })
  return [startOfPrevious, ...tokens, ...encode('.')]
}

async function hear(engine: Whisper, audio: Float32Array, names: readonly string[]): Promise<string> {
  const { model, processor, start, startOfText, noSpeech } = engine
  const opening = [...promptFor(engine, names), ...start]
  const texts: string[] = []
  for (const part of windows(audio)) {
    const { input_features } = (await processor(part)) as { input_features: Tensor }
    const encoded = await model.sessions.model!.run({ input_features: input_features.ort_tensor })
    const encoder_outputs = new Tensor(encoded.last_hidden_state)
    const first = (await model({ encoder_outputs, decoder_input_ids: new Tensor('int64', [BigInt(startOfText)], [1, 1]) })) as { logits: Tensor }
    const silence = probability(first.logits.data as Float32Array, noSpeech)

    const certainty = new Certainty()
    const processors = new LogitsProcessorList()
    processors.push(certainty)
    const seconds = part.length / SAMPLE_RATE
    const output = (await model.generate({
      input_features, encoder_outputs, decoder_input_ids: opening, logits_processor: processors,
      max_new_tokens: Math.min(200, Math.ceil(16 + seconds * 10)),
    } as unknown as Parameters<typeof model.generate>[0])) as Tensor
    const tokens = (output.tolist()[0] as bigint[]).slice(opening.length).map(Number)
    const confidence: Confidence = { noSpeech: silence, logProb: certainty.mean }
    texts.push(cleanTranscript(processor.tokenizer!.decode(tokens, { skip_special_tokens: true }), seconds, confidence))
  }
  return texts.filter(Boolean).join(' ')
}

async function handle(message: ToWorker): Promise<void> {
  if (message.type === 'load') {
    const device = !message.avoidGpu && (await hasGpu()) ? 'webgpu' : 'wasm'
    try {
      env.useBrowserCache = await cacheWorks()
      const engine = await load(message.model, device)
      post({ type: 'starting', device })
      // Compiles the shaders, and shows whether this device really works, by listening to half a second of nothing.
      await hear(engine, new Float32Array(SAMPLE_RATE / 2), [])
      whisper = engine
      post({ type: 'ready', device })
    } catch (error) {
      console.warn(`The speech model did not load (${device}):`, messageOf(error))
      post({ type: 'load-failed', device, kind: error instanceof Failure ? error.kind : 'runtime', message: messageOf(error) })
    }
    return
  }
  const { id, audio, names } = message
  try {
    if (!whisper) throw new Error('The speech model is not loaded.')
    post({ type: 'text', id, text: await hear(whisper, audio, names) })
  } catch (error) {
    console.warn('Transcription failed:', messageOf(error))
    post({ type: 'text-failed', id, message: messageOf(error) })
  }
}

let work = Promise.resolve()
self.onmessage = ({ data }: MessageEvent<ToWorker>) => {
  work = work.then(() => handle(data))
}
