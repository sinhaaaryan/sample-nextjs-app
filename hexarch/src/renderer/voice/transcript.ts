/** How sure the speech model was, from its own probabilities. */
export interface Confidence {
  /** Probability that there is no speech at all. */
  noSpeech: number
  /** Mean log probability of the words it chose. */
  logProb: number
}

/** What Whisper writes when it is given silence or noise: it was trained on subtitles. */
const IMAGINED = new Set([
  'you', 'thank you', 'thank you very much', 'thank you so much', 'thanks', 'thanks for watching', 'thank you for watching', 'thanks for listening',
  'please subscribe', 'bye', 'bye bye', 'goodbye', 'the end', 'the', 'end', 'so', 'i', 'a', 'oh', 'uh', 'um', 'hmm', 'mm', 'mhm', 'music', 'applause', 'silence', 'blank audio',
  "i'm sorry", 'see you next time', "we'll be right back", 'subtitles by the amara org community',
])

/** The words that were said, or '' when the model only imagined some. */
export function cleanTranscript(raw: string, seconds: number, { noSpeech, logProb }: Confidence): string {
  const text = raw
    .replace(/<\|[^|]*\|>/g, ' ')
    // Sound descriptions: "[BLANK_AUDIO]", "(keyboard clicking)", "*sighs*", "♪ la la ♪"
    .replace(/\[[^\]]*\]|\([^)]*\)|\*[^*]+\*|♪[^♪]*♪?/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
  const plain = text.toLowerCase().replace(/[^\p{L}\p{N}' ]+/gu, ' ').replace(/\s+/g, ' ').trim()
  if (!plain || IMAGINED.has(plain)) return ''
  // Measured: speech stays above -0.4 even in noise, silence and noise stay below -1.
  if (logProb < -1 || (logProb < -0.6 && noSpeech > 0.5)) return ''
  const words = plain.split(' ')
  // Nobody speaks this fast; it is a loop or an echo of the prompt.
  if (words.length > 6 + seconds * 6) return ''
  if (words.length >= 10 && new Set(words).size / words.length < 0.3) return ''
  return text
}
