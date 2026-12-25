import { appendFileSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { TranscriptItem } from '@shared/types'
import { FORMAT, Store, type StoredRealm } from './store'
import { cleanUp, temporaryDir } from './test-realm'

afterEach(cleanUp)

const state = (seed: number): StoredRealm =>
  ({ format: FORMAT, seed, turn: { number: 1 }, totals: {}, cities: [], units: [], loops: [], acceptedChanges: {}, settings: {} }) as unknown as StoredRealm
const text = (id: string, words = id): TranscriptItem => ({ id, at: 0, type: 'assistant', text: words })
const noLog = () => {}

describe('realm.json', () => {
  it('is saved once for many changes, and read back', async () => {
    const dir = temporaryDir()
    const store = await Store.open(dir, noLog)
    expect(await store.load()).toEqual({})
    let calls = 0
    for (let i = 1; i <= 50; i++) store.save(() => (calls++, state(i)), true)
    await store.flush()
    expect(calls).toBe(1)
    expect((await store.load()).state?.seed).toBe(50)
    expect(readdirSync(dir)).not.toContain('realm.json.tmp')
  })

  it.each([
    ['cut short', '{"format":1,"seed":', /damaged/],
    ['of another shape', '{"format":1,"cities":3}', /damaged/],
    ['from the future', JSON.stringify({ ...state(1), format: FORMAT + 1 }), /newer version/],
  ])('is kept aside when it is %s', async (_, content, problem) => {
    const dir = temporaryDir()
    writeFileSync(join(dir, 'realm.json'), content)
    const store = await Store.open(dir, noLog)
    const loaded = await store.load()
    expect(loaded.state).toBeUndefined()
    expect(loaded.problem).toMatch(problem)
    store.save(() => state(2), true)
    await store.flush()
    const backup = readdirSync(dir).find((name) => name.startsWith('realm.unreadable-'))!
    expect(readFileSync(join(dir, backup), 'utf8')).toBe(content)
  })
})

describe('transcripts', () => {
  it('replay their ops', async () => {
    const store = await Store.open(temporaryDir(), noLog)
    expect(await store.readTranscript('u')).toEqual([])
    store.appendTranscript('u', [{ op: 'upsert', item: text('a') }])
    store.appendTranscript('u', [{ op: 'append', itemId: 'a', field: 'text', text: '!' }, { op: 'upsert', item: text('b') }])
    await store.flush()
    expect(await store.readTranscript('u')).toEqual([text('a', 'a!'), text('b')])
  })

  it('survive a last line that was cut short, and later appends are not lost with it', async () => {
    const dir = temporaryDir()
    const store = await Store.open(dir, noLog)
    store.appendTranscript('u', [{ op: 'upsert', item: text('a') }])
    await store.flush()
    appendFileSync(join(dir, 'transcripts/u.jsonl'), '{"op":"upsert","item":{"id":"b","te')
    expect(await store.readTranscript('u')).toEqual([text('a')])
    store.appendTranscript('u', [{ op: 'upsert', item: text('c') }])
    await store.flush()
    expect(await store.readTranscript('u')).toEqual([text('a'), text('c')])
  })

  it('are compacted when they have grown by many small steps', async () => {
    const dir = temporaryDir()
    const store = await Store.open(dir, noLog)
    store.appendTranscript('u', [{ op: 'upsert', item: text('a', '') }])
    for (let i = 0; i < 300; i++) store.appendTranscript('u', [{ op: 'append', itemId: 'a', field: 'text', text: 'x' }])
    await store.flush()
    expect(await store.readTranscript('u')).toEqual([text('a', 'x'.repeat(300))])
    expect(readFileSync(join(dir, 'transcripts/u.jsonl'), 'utf8').trim().split('\n')).toHaveLength(1)
  })
})
