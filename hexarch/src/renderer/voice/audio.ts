/** What the speech model expects. */
export const SAMPLE_RATE = 16_000

const FRAME = SAMPLE_RATE / 50

export function rms(samples: Float32Array): number {
  let sum = 0
  for (const sample of samples) sum += sample * sample
  return Math.sqrt(sum / Math.max(1, samples.length))
}

/** 0..1 on a scale that follows loudness as it is heard: -60 dB is nothing, -12 dB is full. */
export const meter = (level: number): number => Math.min(1, Math.max(0, (20 * Math.log10(level + 1e-9) + 60) / 48))

export type Loudness =
  | 'dead' // every sample zero: a muted device, or one the system keeps from us
  | 'quiet'
  | 'audible'

/** A cheap first check. Whether audible sound is speech is for the model to say. */
export function loudness(samples: Float32Array): Loudness {
  if (samples.every((sample) => sample === 0)) return 'dead'
  let loud = 0
  for (let i = 0; i + FRAME <= samples.length; i += FRAME) if (rms(samples.subarray(i, i + FRAME)) > 0.0025) loud++
  // Half a word is about 60 ms.
  return loud >= 3 ? 'audible' : 'quiet'
}

export function concat(chunks: readonly Float32Array[]): Float32Array {
  const all = new Float32Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0))
  let at = 0
  for (const chunk of chunks) {
    all.set(chunk, at)
    at += chunk.length
  }
  return all
}

/** Whisper hears 30 seconds at a time. Longer audio is cut at the quietest moment near each limit. */
export function windows(samples: Float32Array, limit = 30 * SAMPLE_RATE, search = 6 * SAMPLE_RATE): Float32Array[] {
  const parts: Float32Array[] = []
  let rest = samples
  while (rest.length > limit) {
    let cut = limit
    let quietest = Infinity
    for (let at = limit - search; at + FRAME * 5 <= limit; at += FRAME) {
      const level = rms(rest.subarray(at, at + FRAME * 5))
      if (level < quietest) {
        quietest = level
        cut = at + FRAME * 2
      }
    }
    parts.push(rest.subarray(0, cut))
    rest = rest.subarray(cut)
  }
  return [...parts, rest]
}
