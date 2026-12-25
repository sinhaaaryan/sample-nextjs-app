import { describe, expect, it } from 'vitest'
import { applyCompletion, completionAt, leadingUnit, rank, routeText } from './routing'

const units = [{ id: 'a', name: 'Ada' }, { id: 'a2', name: 'Ada Two' }, { id: 'k', name: 'Kepler' }]

describe('who a line is for', () => {
  const route = (text: string, over = {}) => routeText(text, { units, selectedUnitId: 'k', realmMode: false, ...over })
  it('is the selected unit by default', () => expect(route('fix the tests')).toEqual({ to: 'unit', unitId: 'k' }))
  it('is somebody else when the line starts with their name', () => {
    expect(route('Ada, run the tests')).toEqual({ to: 'realm', unitId: 'a' })
    expect(route('ada two: run the tests')).toEqual({ to: 'realm', unitId: 'a2' })
  })
  it('is the app after Cmd+K, with nobody selected, or once the unit is gone', () => {
    expect(route('end turn', { realmMode: true })).toEqual({ to: 'realm' })
    expect(route('end turn', { selectedUnitId: undefined })).toEqual({ to: 'realm' })
    expect(route('end turn', { selectedUnitId: 'gone' })).toEqual({ to: 'realm' })
  })
  it('does not take a longer word for a name', () => {
    expect(leadingUnit('Adapt the layout', units)).toBeUndefined()
    expect(leadingUnit('tell Ada', units)).toBeUndefined()
  })
})

describe('completion', () => {
  it('offers commands only at the very start', () => {
    expect(completionAt('/rev', 4)).toEqual({ kind: 'command', query: '/rev', from: 0, to: 4 })
    expect(completionAt('see /rev', 8)).toBeNull()
  })
  it('offers files after any space, up to the caret', () => {
    expect(completionAt('look at @src/a now', 14)).toEqual({ kind: 'file', query: 'src/a', from: 8, to: 14 })
    expect(completionAt('mail me@home', 12)).toBeNull()
  })
  it('puts the choice in place with one space after it', () => {
    const c = completionAt('look at @sr now', 11)!
    expect(applyCompletion('look at @sr now', c, 'src/a.ts')).toEqual({ text: 'look at @src/a.ts now', caret: 18 })
  })
})

it('ranks starts before word starts before the rest', () => {
  expect(rank('se', ['close', 'Open settings', 'Settings', 'Next'], (x) => x)).toEqual(['Settings', 'Open settings', 'close'])
  expect(rank('unit new', ['New unit', 'Ledger'], (x) => x)).toEqual(['New unit'])
  expect(rank('', ['b', 'a'], (x) => x)).toEqual(['b', 'a'])
})
