import { describe, expect, test } from 'vitest'
import { concat, loudness, meter, SAMPLE_RATE, windows } from './audio'
import { chooseVoice, type VoiceInfo } from './speaker'
import { speakable } from './speakable'
import { cleanTranscript } from './transcript'

const noise = (level: number, seconds: number) => Float32Array.from({ length: Math.round(seconds * SAMPLE_RATE) }, (_, i) => level * Math.sin(i * 1.7))

describe('audio', () => {
  test('loudness', () => {
    expect(loudness(new Float32Array(16000))).toBe('dead')
    expect(loudness(noise(0.002, 1))).toBe('quiet')
    expect(loudness(concat([noise(0.001, 1), noise(0.05, 0.1), noise(0.001, 1)]))).toBe('audible')
  })
  test('meter spans quiet to loud', () => expect([0, 0.001, 0.25, 1].map((level) => Math.round(meter(level) * 10) / 10)).toEqual([0, 0, 1, 1]))
  test('long audio is cut in a pause, and nothing is lost', () => {
    const audio = concat([noise(0.2, 27), noise(0, 0.5), noise(0.2, 20)])
    const parts = windows(audio)
    expect(parts).toHaveLength(2)
    expect(parts[0]!.length / SAMPLE_RATE).toBeGreaterThan(27)
    expect(parts[0]!.length / SAMPLE_RATE).toBeLessThan(27.5)
    expect(concat(parts)).toEqual(audio)
    expect(windows(noise(0.2, 60)).every((part) => part.length <= 30 * SAMPLE_RATE)).toBe(true)
  })
})

describe('cleanTranscript', () => {
  const sure = { noSpeech: 0.02, logProb: -0.1 }
  test.each(['Thank you.', ' you', '[BLANK_AUDIO]', '(keyboard clicking)', '♪', '*sigh*', 'Thanks for watching!', '.', '...', ''])('%j is nothing', (text) => expect(cleanTranscript(text, 2, sure)).toBe(''))
  test('keeps what was said', () => {
    expect(cleanTranscript(' Ada, run the tests.', 2, sure)).toBe('Ada, run the tests.')
    expect(cleanTranscript('[noise] Yes.', 1, sure)).toBe('Yes.')
    expect(cleanTranscript('Thank you, Ada, now run the tests', 3, sure)).toBe('Thank you, Ada, now run the tests')
  })
  test('drops what the model does not believe itself', () => {
    expect(cleanTranscript('End turn.', 2, { noSpeech: 0.9, logProb: -0.8 })).toBe('')
    expect(cleanTranscript('Approve.', 2, { noSpeech: 0.1, logProb: -1.4 })).toBe('')
  })
  test('drops loops', () => expect(cleanTranscript('go go go go go go go go go go go go', 10, sure)).toBe(''))
})

describe('speakable', () => {
  test.each([
    ['Fixed `useAuth()` in `src/hooks/useAuth.ts`.', 'Fixed use Auth in use Auth dot T S.'],
    ['## Done\n- **Tests** pass\n- see src/main/realm/realm.ts:42', 'Done. Tests pass. see realm dot T S line 42.'],
    ['Run it:\n```sh\nnpm test\n```\nThen commit.', 'Run it: Some code. Then commit.'],
    ['See [the docs](https://example.com/a/b) or https://github.com/x/y/pull/3.', 'See the docs or a link to github dot com.'],
    ['Ran `npm run test:unit` ✅', 'Ran npm run test unit.'],
    ['| File | Lines |\n|---|---|\n| a.ts | 3 |', 'File, Lines. a dot T S, 3.'],
    ['Reverted 3f2a91bc0', 'Reverted a commit.'],
    ['Read and/or write', 'Read and or or write.'],
    ['old_name -> newName', 'old name to new Name.'],
    ['It is 3 * 4 * 5', 'It is 3 4 5.'],
  ])('%j', (text, spoken) => expect(speakable(text)).toBe(spoken))
  test('long text ends early', () => expect(speakable('This is a sentence. '.repeat(100)).length).toBeLessThanOrEqual(600))
})

describe('chooseVoice', () => {
  const voice = (name: string, patch: Partial<VoiceInfo> = {}): VoiceInfo => ({ name, lang: 'en-US', localService: true, default: false, ...patch })
  const voices = [voice('Albert'), voice('Thomas', { lang: 'fr-FR' }), voice('Samantha', { default: true }), voice('Ava (Premium)'), voice('Google US English', { localService: false })]
  test('the one asked for', () => expect(chooseVoice(voices, 'Albert', 'en-US')?.name).toBe('Albert'))
  test('the best installed one otherwise', () => {
    expect(chooseVoice(voices, 'Gone', 'en-US')?.name).toBe('Ava (Premium)')
    expect(chooseVoice(voices.slice(0, 3), undefined, 'en-US')?.name).toBe('Samantha')
    expect(chooseVoice([], undefined, 'en-US')).toBeUndefined()
  })
})
