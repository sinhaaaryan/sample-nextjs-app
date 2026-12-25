import { describe, expect, it } from 'vitest'
import { hexDistance, hexKey, hexSpiral } from '@shared/hex'
import type { TranscriptItem, TranscriptOp } from '@shared/types'
import { plain } from './describe'
import { matchFiles } from './files'
import { NAME_POOL, pickName, slug } from './names'
import { CITY_SPACING, placeCity, placeUnit, TERRITORY_RADIUS } from './placement'
import { DEFAULT_SETTINGS, mergeSettings, restoreSettings } from './settings'
import { pushOp, Transcript } from './transcript'

function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, i) => i)
  for (let i = 1; i <= a.length; i++) {
    const next = [i]
    for (let j = 1; j <= b.length; j++) next[j] = Math.min(row[j]! + 1, next[j - 1]! + 1, row[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1))
    row = next
  }
  return row.at(-1)!
}

/** Roughly how a name sounds: similar consonants merged, vowels reduced to one. */
const sound = (name: string): string =>
  name.toLowerCase().replace(/ph/g, 'f').replace(/th/g, 't').replace(/zh|ch|sh|j/g, 'S').replace(/ck|c(?=[eiy])/g, 's').replace(/[ckqx]/g, 'k')
    .replace(/[vw]/g, 'f').replace(/z/g, 's').replace(/[dt]/g, 't').replace(/[bp]/g, 'p').replace(/g/g, 'k').replace(/h/g, '')
    .replace(/[aeiouy]+/g, 'a').replace(/(.)\1/g, '$1')

describe('names', () => {
  it('sound unlike each other', () => {
    const close: string[] = []
    NAME_POOL.forEach((a, i) => NAME_POOL.slice(i + 1).forEach((b) => {
      if (sound(a) === sound(b) || editDistance(a.toLowerCase(), b.toLowerCase()) < 3) close.push(`${a}/${b}`)
    }))
    expect(close).toEqual([])
  })

  it('are never handed out twice, even when the pool is empty', () => {
    const taken: string[] = []
    for (let i = 0; i < NAME_POOL.length * 2 + 5; i++) taken.push(pickName(taken))
    expect(new Set(taken.map((name) => name.toLowerCase())).size).toBe(taken.length)
    expect(taken.at(-1)).toMatch(/ 3$/)
  })

  it('become safe branch names', () => {
    expect(slug('Ada 2')).toBe('ada-2')
    expect(slug('Túpac --Yupanqui..')).toBe('tupac-yupanqui')
    expect(slug('子')).toBe('unit')
  })
})

describe('placement', () => {
  it('keeps territories apart', () => {
    const cities = [{ q: 0, r: 0 }]
    for (let i = 0; i < 15; i++) cities.push(placeCity(cities, cities, i % 2 ? { q: 1, r: 1 } : undefined))
    const land = cities.flatMap((city) => [...hexSpiral(city, TERRITORY_RADIUS)].map(hexKey))
    expect(new Set(land).size).toBe(land.length)
    expect(placeCity(cities, cities, { q: 100, r: 0 })).toEqual({ q: 100, r: 0 })
  })

  it('puts units on the nearest free hex', () => {
    const occupied = [{ q: 0, r: 0 }]
    for (let i = 0; i < 6; i++) occupied.push(placeUnit(occupied, occupied[0]!))
    expect(occupied.slice(1).every((hex) => hexDistance(hex, occupied[0]!) === 1)).toBe(true)
    expect(hexDistance(placeUnit(occupied, occupied[0]!), occupied[0]!)).toBe(2)
    expect(CITY_SPACING).toBe(TERRITORY_RADIUS * 2 + 1)
  })
})

describe('transcript ops', () => {
  const text = (id: string, words: string): TranscriptItem => ({ id, at: 0, type: 'assistant', text: words })

  it('give the same result batched as one by one', () => {
    const ops: TranscriptOp[] = [
      { op: 'upsert', item: text('a', 'x') },
      { op: 'append', itemId: 'a', field: 'text', text: 'y' },
      { op: 'append', itemId: 'a', field: 'text', text: 'z' },
      { op: 'upsert', item: text('b', '1') },
      { op: 'upsert', item: text('b', '2') },
      { op: 'append', itemId: 'a', field: 'text', text: '!' },
    ]
    const direct = new Transcript()
    const batch: TranscriptOp[] = []
    for (const op of ops) {
      direct.apply(op)
      pushOp(batch, op)
    }
    const batched = new Transcript()
    for (const op of batch) batched.apply(op)
    expect(batch).toHaveLength(4)
    expect(batched.all()).toEqual(direct.all())
    expect(direct.all()).toEqual([text('a', 'xyz!'), text('b', '2')])
    pushOp(batch, { op: 'reset', items: [] })
    expect(batch).toHaveLength(1)
  })

  it('ignore appends to unknown items and leave lists already handed out alone', () => {
    const transcript = new Transcript([text('a', 'x')])
    const before = transcript.all()
    expect(transcript.apply({ op: 'append', itemId: 'nope', field: 'text', text: 'y' })).toBe(false)
    transcript.apply({ op: 'append', itemId: 'a', field: 'text', text: 'y' })
    expect(before).toEqual([text('a', 'x')])
  })
})

describe('matchFiles', () => {
  const files = ['src/app/page.tsx', 'src/app/layout.tsx', 'package.json', 'src/pages/index.ts', 'docs/deep/er/page.md']

  it('prefers file names over directories over loose matches', () => {
    expect(matchFiles(files, 'page')).toEqual(['src/app/page.tsx', 'docs/deep/er/page.md', 'src/pages/index.ts', 'package.json'])
    expect(matchFiles(files, 'srclay')).toEqual(['src/app/layout.tsx'])
    expect(matchFiles(files, 'app/page')[0]).toBe('src/app/page.tsx')
    expect(matchFiles(files, 'zzz')).toEqual([])
    expect(matchFiles(files, '')[0]).toBe('package.json')
  })

  it('is fast on big projects', () => {
    const many = Array.from({ length: 150_000 }, (_, i) => `packages/p${i % 100}/src/module-${i}/index.ts`)
    const start = performance.now()
    matchFiles(many, 'mod9idx')
    expect(performance.now() - start).toBeLessThan(1000)
  })
})

describe('settings', () => {
  it('merge deeply, clear optional ones and refuse nonsense', () => {
    const next = mergeSettings(DEFAULT_SETTINGS, { claudePath: '/bin/claude', voice: { rate: 1.5 }, bogus: 1 })
    expect(next).toEqual({ ...DEFAULT_SETTINGS, claudePath: '/bin/claude', voice: { ...DEFAULT_SETTINGS.voice, rate: 1.5 } })
    expect(mergeSettings(next, { claudePath: undefined })).not.toHaveProperty('claudePath')
    expect(() => mergeSettings(next, { stallMinutes: -1 })).toThrow(/stallMinutes/)
  })

  it('survive damage one value at a time', () => {
    const restored = restoreSettings({ stallMinutes: 'soon', notifications: false, voice: { rate: 99, readBackMs: 0 } }, DEFAULT_SETTINGS)
    expect(restored).toEqual({ ...DEFAULT_SETTINGS, notifications: false, voice: { ...DEFAULT_SETTINGS.voice, readBackMs: 0 } })
  })
})

it('turns markdown into something speakable', () => {
  expect(plain('## Done\n\nI fixed **two** things:\n\n- the `login` page\n- [docs](http://x)\n\n```sh\nrm -rf\n```\nAll good.')).toBe(
    'Done. I fixed two things: the login page; docs; All good.',
  )
  expect(plain('word '.repeat(200)).length).toBeLessThanOrEqual(401)
})
