import type { PendingRequest } from '@shared/types'
import { expect, it } from 'vitest'
import { aLoop, aRealm, aUnit } from './fixtures'
import { arrange, unitRows } from './overview'

const rows = unitRows(aRealm({
  units: [
    aUnit('ada', { status: 'working' }),
    aUnit('bohr', { requests: [{ id: 'r' } as PendingRequest] }),
    aUnit('curie', { requests: [{ id: 's', standing: true } as PendingRequest] }),
    aUnit('darwin'),
    aUnit('euler', { inTerminal: true, status: 'dormant' }),
  ],
  loops: [aLoop('1', 'permission', 'bohr'), aLoop('2', 'report', 'darwin')],
}))
const names = (over: object) => arrange(rows, { sort: 'name', reverse: false, text: '', status: 'all', ...over }).map((r) => r.unit.name)

it('puts who needs you first', () => expect(names({ sort: 'needs' })).toEqual(['Bohr', 'Darwin', 'Ada', 'Curie', 'Euler']))
it('turns the order around', () => expect(names({ reverse: true })[0]).toBe('Euler'))
it('counts an idle unit with an open question as busy, but not one with a standing offer', () => {
  expect(names({ status: 'idle' })).toEqual(['Curie', 'Darwin'])
})
it('does not count a unit as free while its terminal is open', () => expect(names({ status: 'idle' })).not.toContain('Euler'))
it('filters by every word', () => {
  expect(names({ text: 'web bo' })).toEqual(['Bohr'])
  expect(names({ status: 'needs' })).toEqual(['Bohr', 'Darwin'])
})
