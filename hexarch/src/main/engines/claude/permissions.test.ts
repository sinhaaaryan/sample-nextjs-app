import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk'
import { describe, expect, it } from 'vitest'
import {
  describeSuggestions, formResult, lastingGrant, permissionRequest, permissionResult, planRequest, planResult, questionRequest, questionResult, type AskOptions,
} from './permissions'

const ask = (extra: Partial<AskOptions> = {}): AskOptions => ({ requestId: 'r', toolUseID: 't', ...extra }) as AskOptions
const context = { cwd: '/p', now: 1 }
const rule: PermissionUpdate = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }] }
const edits: PermissionUpdate = { type: 'setMode', mode: 'acceptEdits', destination: 'session' }

describe('permission requests', () => {
  it('shows the change an edit would make', () => {
    const request = permissionRequest('Edit', { file_path: '/p/src/a.ts', old_string: 'b', new_string: 'B' }, ask(), { ...context, current: 'a\nb\nc\n' })
    expect(request.title).toBe('Edit src/a.ts')
    expect(request.tool.diffs).toEqual([{ path: 'src/a.ts', status: 'modified', insertions: 1, deletions: 1, patch: '@@ -1,3 +1,3 @@\n a\n-b\n+B\n c' }])
    expect(permissionRequest('Write', { file_path: '/p/n', content: 'x\n' }, ask(), { ...context, current: null }).tool.diffs).toMatchObject([{ status: 'added', insertions: 1 }])
    expect(permissionRequest('Write', { file_path: '/p/n', content: 'x\n' }, ask(), { ...context, current: 'y\n' }).tool.diffs).toMatchObject([{ status: 'modified', deletions: 1 }])
  })

  it('takes replacement text literally', () => {
    const request = permissionRequest('Edit', { file_path: '/p/a', old_string: 'x', new_string: "$& $' $1" }, ask(), { ...context, current: 'x\n' })
    expect(request.tool.diffs![0]!.patch).toContain("+$& $' $1")
  })

  it('offers to always allow the command, not a change of stance that comes along', () => {
    const suggestions: PermissionUpdate[] = [rule, { type: 'addDirectories', directories: ['/p'], destination: 'session' }, edits]
    const request = permissionRequest('Bash', { command: 'npm test' }, ask({ suggestions }), context)
    expect(request.options.map((option) => option.label)).toEqual(['Allow once', 'Always allow `npm test` in this project', 'Deny'])
    const result = permissionResult(request, { optionId: 'allow-always' }, suggestions)
    expect(result).toMatchObject({ behavior: 'allow', updatedPermissions: lastingGrant(suggestions) })
    expect(lastingGrant(suggestions)).not.toContain(edits)
    expect(lastingGrant([edits])).toEqual([edits])
  })

  it('leaves out "always" when told to or when there is nothing to grant', () => {
    const roles = (options: AskOptions) => permissionRequest('Bash', { command: 'x' }, options, context).options.map((option) => option.role)
    expect(roles(ask({ suggestions: [rule], suppressAlwaysAllowRule: true }))).toEqual(['allow', 'deny'])
    expect(roles(ask())).toEqual(['allow', 'deny'])
    expect(roles(ask({ defaultToNo: true }))[0]).toBe('deny')
  })

  it('says how far a grant reaches', () => {
    const allow = (toolName: string, ruleContent?: string, destination: PermissionUpdate['destination'] = 'session') =>
      describeSuggestions([{ type: 'addRules', behavior: 'allow', destination, rules: [{ toolName, ruleContent }] }], '/p')
    expect(allow('Bash', 'git log:*', 'userSettings')).toBe('commands starting with `git log` in every project')
    expect(allow('Bash')).toBe('every use of Bash for this session')
    expect(allow('mcp__jira__search')).toBe('search from jira for this session')
    expect(allow('WebFetch', 'domain:example.com')).toBe('fetching from example.com for this session')
    expect(describeSuggestions([{ type: 'addDirectories', directories: ['/etc'], destination: 'session' }], '/p')).toBe('access to /etc for this session')
  })

  it('passes the reason for a refusal on and rejects unknown answers', () => {
    const request = permissionRequest('Bash', { command: 'x' }, ask(), context)
    expect(permissionResult(request, { optionId: 'deny', message: ' use yarn ' }, undefined)).toMatchObject({ behavior: 'deny', message: 'The user denied this action and said: use yarn' })
    expect(() => permissionResult(request, { optionId: 'allow-always' }, undefined)).toThrow()
    expect(() => permissionResult(request, {}, undefined)).toThrow()
  })
})

describe('questions, plans and forms', () => {
  const input = { questions: [
    { question: 'Which?', header: 'H', options: [{ label: 'A' }, { label: 'B' }], multiSelect: true },
    { question: 'Why?', options: [] },
  ] }

  it('answers by question text', () => {
    const { questions } = questionRequest(input, 'r', 1)!
    expect(questionResult(questions, input, { answers: { q1: ['A', 'B'] }, message: 'soon' })).toMatchObject({
      behavior: 'allow', updatedInput: { questions: input.questions, answers: { 'Which?': 'A, B', 'Why?': '[No preference]' }, annotations: { 'Which?': { notes: 'soon' } } },
    })
    expect(questionResult(questions, input, { answers: {} })).toMatchObject({ behavior: 'deny' })
    expect(questionRequest({ questions: 'x' }, 'r', 1)).toBeUndefined()
  })

  it('approves a plan into the stance that was picked', () => {
    expect(planRequest({ plan: '1. x' }, 'r', 1).plan).toBe('1. x')
    expect(planResult({ optionId: 'approve-edits' })).toMatchObject({ updatedPermissions: [{ mode: 'acceptEdits' }] })
    expect(planResult({ optionId: 'approve-ask' })).toMatchObject({ updatedPermissions: [{ mode: 'default' }] })
    expect(planResult({ optionId: 'keep-planning', message: 'smaller' })).toMatchObject({ behavior: 'deny', message: expect.stringContaining('smaller') })
    expect(() => planResult({})).toThrow()
  })

  it('submits or declines a form', () => {
    expect(formResult({ answers: { a: 1 } })).toEqual({ action: 'accept', content: { a: 1 } })
    expect(formResult({ optionId: 'decline' })).toEqual({ action: 'decline' })
  })
})
