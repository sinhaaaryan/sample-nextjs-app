import { describe, expect, it } from 'vitest'
import type { TranscriptItem } from '@shared/types'
import { BRIEF_BUDGET, CARRY_ON, DECISION_PREFIX, squeeze, writeBrief, type BriefInput } from './handoff'

let n = 0
const at = 0
const user = (text: string): TranscriptItem => ({ id: `u${n++}`, at, type: 'user', text, via: 'text' })
const says = (text: string, escortId?: string): TranscriptItem => ({ id: `a${n++}`, at, type: 'assistant', text, ...(escortId ? { escortId } : {}) })
const ran = (title: string, extra: object = {}): TranscriptItem => ({ id: `t${n++}`, at, type: 'tool', name: 'Bash', kind: 'command', title, status: 'done', ...extra })
const edited = (path: string, insertions: number, deletions: number, status: 'added' | 'modified' = 'modified'): TranscriptItem => ({
  id: `e${n++}`, at, type: 'tool', name: 'Edit', kind: 'edit', title: path, status: 'done', diffs: [{ path, patch: '', status, insertions, deletions }],
})

const brief = (items: TranscriptItem[], extra: Partial<BriefInput> = {}): string =>
  writeBrief({ items, from: 'Claude Code', resuming: false, cwd: '/work/shop', objective: 'Fix the login page', todos: [], ...extra })

describe('writeBrief', () => {
  it('holds everything the next engine needs', () => {
    const text = brief(
      [
        user('Fix the login page. Do not touch the API.'),
        says('Let me look.'),
        edited('src/login.tsx', 3, 1, 'added'),
        edited('src/login.tsx', 2, 0),
        ran('npm test', { status: 'failed', exitCode: 1, output: 'line\nExpected 2, got 3' }),
        ran('npm run build', { exitCode: 0 }),
        ran('rm -rf dist', { status: 'denied' }),
        { id: `${DECISION_PREFIX}1`, at, type: 'notice', level: 'info', text: 'You refused to let it run `rm -rf dist`: keep dist' },
        user('Use the new button component.'),
        { id: 'p', at, type: 'plan', text: '1. Replace the button' },
        says('helper chatter', 'escort-1'),
        says('One test still fails because of the locale.'),
        user(CARRY_ON),
      ],
      {
        todos: [{ id: '1', text: 'Find the bug', status: 'done' }, { id: '2', text: 'Fix the test', status: 'active' }],
        inFlight: 'Running npm test',
        git: {
          survey: { git: { branch: 'main', ahead: 0, behind: 0, changedFiles: 1, insertions: 5, deletions: 1 }, files: ['src/login.tsx'], fingerprint: '' },
          commits: ['abc123 start'],
        },
      },
    )
    for (const part of [
      'Claude Code', '/work/shop', '## Objective\nFix the login page', 'Do not touch the API.', 'Use the new button component.', 'keep dist',
      '- src/login.tsx (added, +5 -1)', 'npm test → failed, exit code 1', 'Expected 2, got 3', 'npm run build → ok', 'rm -rf dist → not allowed by the user',
      '1. Replace the button', 'One test still fails because of the locale.', '[~] Fix the test', 'Branch main', 'abc123 start', 'Interrupted while\nRunning npm test',
    ]) expect(text).toContain(part)
    expect(text).not.toContain('helper chatter')
    expect(text).not.toContain(CARRY_ON)
    expect(text.indexOf('Do not touch')).toBeLessThan(text.indexOf('Use the new button'))
  })

  it('stays within budget and drops the oldest instructions first', () => {
    const items = Array.from({ length: 400 }, (_, i) => [
      user(`Instruction number ${i}. ${'Mind the details. '.repeat(20)}`), says(`Answer ${i}. ${'text '.repeat(300)}`), edited(`src/file-${i}.ts`, 1, 1),
      ran(`command ${i}`, { status: 'failed', output: 'x'.repeat(3000) }),
    ]).flat()
    const text = brief(items, {
      todos: Array.from({ length: 200 }, (_, i) => ({ id: `${i}`, text: `Todo ${i} `.repeat(10), status: 'pending' as const })),
      inFlight: 'y'.repeat(9000), objective: 'z'.repeat(9000),
      git: { survey: { git: { branch: 'main', ahead: 0, behind: 0, changedFiles: 900, insertions: 0, deletions: 0 }, files: Array.from({ length: 900 }, (_, i) => 'f'.repeat(90) + i), fingerprint: '' }, commits: [] },
    })
    expect(text.length).toBeLessThanOrEqual(BRIEF_BUDGET)
    expect(text.length).toBeGreaterThan(BRIEF_BUDGET * 0.7)
    const kept = [...text.matchAll(/Instruction number (\d+)\./g)].map((match) => Number(match[1]))
    expect(kept.length).toBeGreaterThan(15)
    expect(kept).toEqual(Array.from({ length: kept.length }, (_, i) => 400 - kept.length + i))
    expect(text).toMatch(new RegExp(`\\(${400 - kept.length} earlier messages left out\\)`))
    expect(text).toContain('src/file-399.ts')
    expect(text).toContain('Answer 399.')
  })

  it('gives short transcripts all the room their instructions need', () => {
    const long = `Start. ${'constraint '.repeat(1200)}End.`
    expect(brief([user(long), user('Short one')])).toContain(long.trim())
  })

  it('does not let one giant paste push out the rest', () => {
    const text = brief([user('Never use tabs.'), user(`Look at this log: ${'log '.repeat(20_000)}`), user('Now fix it.')])
    expect(text.length).toBeLessThanOrEqual(BRIEF_BUDGET)
    expect(text).toContain('Never use tabs.')
    expect(text).toContain('Look at this log')
    expect(text).toContain('Now fix it.')
  })

  it('works with nothing to tell', () => {
    expect(brief([], { objective: '' })).toMatch(/^# Handoff/)
  })

  it('tells a returning engine only about the meantime', () => {
    expect(brief([user('More')], { resuming: true, from: 'Codex' })).toMatch(/taking this work back.*Codex/s)
  })
})

it('squeezes from the middle', () => {
  const text = squeeze(`start${'.'.repeat(500)}end`, 100)
  expect(text.length).toBeLessThanOrEqual(100)
  expect(text).toMatch(/^start.*shortened.*end$/s)
})
