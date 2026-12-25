import type { EngineStatus, PendingRequest, Question } from '@shared/types'
import { describe, expect, it } from 'vitest'
import { answersFor, formAnswers, formFields, isAnswered, missingField, pickOption, replyCommand, toAnswers, typeAnswer } from './answers'
import { aLoop, aUnit } from './fixtures'

const unit = aUnit('ada')
const request = {
  id: 'r1', createdAt: 0, kind: 'permission', title: 'Run', options: [{ id: 'yes', label: 'Allow', role: 'allow' }, { id: 'no', label: 'Deny', role: 'deny' }],
} as unknown as PendingRequest
const engine = (id: string, over = {}) => ({ id, name: id, installed: true, signedIn: true, ...over }) as EngineStatus
const loop = aLoop('l1', 'permission', 'ada', { requestId: 'r1' })
const base = { unit, engines: [], now: 1000 }

describe('answers', () => {
  it('are the options of the request, in order', () => {
    const answers = answersFor(loop, { ...base, request })
    expect(answers.map((a) => [a.label, a.tone])).toEqual([['Allow', 'go'], ['Deny', 'stop']])
    expect(answers[0]!.effect).toEqual({ do: 'send', commands: [{ type: 'unit.respond', unitId: 'ada', requestId: 'r1', response: { optionId: 'yes' } }] })
  })
  it('are none while the request is not known, rather than a guess', () => expect(answersFor(loop, base)).toEqual([]))
  it('let a standing request be dismissed, and only that kind', () => {
    const last = answersFor(loop, { ...base, request: { ...request, standing: true } }).at(-1)!
    expect(last).toMatchObject({ label: 'Dismiss', effect: { commands: [{ type: 'loop.close', loopId: 'l1' }] } })
  })
  it('offer another engine after an error only when it can take over', () => {
    const labels = (engines: EngineStatus[]) => answersFor(aLoop('e', 'error', 'ada'), { ...base, engines }).map((a) => a.label)
    expect(labels([engine('claude'), engine('codex')])).toContain('Hand over to codex')
    expect(labels([engine('codex', { signedIn: false })]).join()).not.toContain('Hand over')
    expect(labels([engine('sim')]).join()).not.toContain('Hand over')
  })
  it('read a report with the first key', () => {
    expect(answersFor(aLoop('p', 'report', 'ada'), base)[0]).toMatchObject({ label: 'Mark as read', effect: { commands: [{ type: 'loop.close' }] } })
  })
})

describe('a typed reply', () => {
  it('turns a permission down and says what to do instead', () => {
    expect(replyCommand(loop, 'use yarn', { unit, request })).toEqual({ type: 'unit.respond', unitId: 'ada', requestId: 'r1', response: { optionId: 'no', message: 'use yarn' } })
  })
  it('is an order when nothing is pending or the request is standing', () => {
    const order = { type: 'unit.order', unitId: 'ada', text: 'go', via: 'text' }
    expect(replyCommand(loop, 'go', { unit })).toEqual(order)
    expect(replyCommand(loop, 'go', { unit, request: { ...request, standing: true } })).toEqual(order)
  })
  it('goes nowhere without a unit', () => expect(replyCommand(loop, 'go', {})).toBeNull())
})

describe('questions', () => {
  const one = { id: 'q1', options: [] } as unknown as Question
  const many = { id: 'q2', multiSelect: true, options: [] } as unknown as Question
  it('hold one choice or several', () => {
    let draft = pickOption(pickOption({}, one, 'A'), one, 'B')
    draft = pickOption(pickOption(pickOption(draft, many, 'X'), many, 'Y'), many, 'X')
    expect(toAnswers(draft, [one, many])).toEqual({ q1: ['B'], q2: ['Y'] })
  })
  it('take an own answer instead of one choice, or beside several', () => {
    let draft = typeAnswer(pickOption({}, one, 'A'), one, ' mine ')
    draft = typeAnswer(pickOption(draft, many, 'X'), many, 'also')
    expect(toAnswers(draft, [one, many])).toEqual({ q1: ['mine'], q2: ['X', 'also'] })
  })
  it('keep secrets exactly as typed', () => {
    const secret = { ...one, secret: true }
    expect(toAnswers(typeAnswer({}, secret, ' pw '), [secret])).toEqual({ q1: [' pw '] })
  })
  it('are not answered by blanks', () => expect(isAnswered(typeAnswer({}, one, '  '), one)).toBe(false))
})

describe('forms', () => {
  const fields = formFields({
    required: ['team'],
    properties: { team: { type: 'string', enum: ['web', 'ops'], enumNames: ['Web', 'Operations'] }, points: { type: 'integer', title: 'Points' }, urgent: { type: 'boolean', default: true } },
  })
  it('come from the schema', () => {
    expect(fields.map((f) => [f.label, f.type, f.required, f.initial])).toEqual([['team', 'select', true, ''], ['Points', 'number', false, ''], ['urgent', 'boolean', false, true]])
    expect(formFields(undefined)).toEqual([])
  })
  it('send typed values and leave out empty ones', () => {
    expect(formAnswers(fields, { team: 'ops', points: '3' })).toEqual({ team: 'ops', points: 3, urgent: true })
    expect(formAnswers(fields, { team: 'ops' })).toEqual({ team: 'ops', urgent: true })
  })
  it('say what is missing', () => {
    expect(missingField(fields, {})?.name).toBe('team')
    expect(missingField(fields, { team: 'web' })).toBeUndefined()
  })
})
