import { describe, expect, it } from 'vitest'
import type { ServerRequest } from './protocol'
import { openRequest, type RequestContext } from './requests'

const context: RequestContext = { id: 'r', now: 1, cwd: '/repo' }
const open = (method: string, params: object, extra: Partial<RequestContext> = {}) => openRequest({ method, params: { threadId: 't', itemId: 'i', ...params } } as ServerRequest, { ...context, ...extra })
const options = (opened: ReturnType<typeof open>) => (opened?.request.kind === 'permission' ? opened.request.options : [])

describe('command approval', () => {
  const method = 'item/commandExecution/requestApproval'

  it('offers what Codex accepts, saying how far each answer goes', () => {
    const amendment = { acceptWithExecpolicyAmendment: { execpolicy_amendment: ['npm', 'run'] } }
    const opened = open(method, { command: "/bin/zsh -lc 'npm run build'", cwd: '/repo/app', availableDecisions: ['accept', amendment, 'cancel'] })
    expect(opened?.request).toMatchObject({ id: 'r', title: 'Run npm run build', tool: { command: 'npm run build', cwd: '/repo/app' } })
    expect(options(opened).map(({ id, role }) => [id, role])).toEqual([['accept', 'allow'], ['session', 'allow-always'], ['rule', 'allow-always'], ['decline', 'deny'], ['cancel', 'deny']])
    expect(options(opened)[2]).toMatchObject({ label: 'Always allow `npm run`', description: expect.stringContaining('in all projects') })
    expect(opened?.answer({ optionId: 'rule' }).result).toEqual({ decision: amendment })
    expect(opened?.answer({ optionId: 'cancel', message: ' Why? ' })).toEqual({ result: { decision: 'cancel' }, guidance: 'Why?', endsTurn: true })
    expect(opened?.answer({}).result).toEqual({ decision: 'decline' })
    expect(() => opened?.answer({ optionId: 'other' })).toThrow()
  })

  it('keeps to the list for network access, naming the host', () => {
    const rule = (action: string) => ({ applyNetworkPolicyAmendment: { network_policy_amendment: { host: 'example.com', action } } })
    const opened = open(method, { networkApprovalContext: { host: 'example.com', protocol: 'https' }, availableDecisions: ['accept', 'acceptForSession', rule('allow'), 'cancel', 'somethingNew'] })
    expect(opened?.request).toMatchObject({ title: 'Connect to example.com' })
    expect(options(opened).map((option) => option.label)).toEqual(['Allow once', 'Allow for this session', 'Always allow example.com', 'Deny and stop'])
  })

  it('works without a list, for older versions', () => {
    const opened = open(method, { command: 'ls', proposedExecpolicyAmendment: ['ls'] }, { escortId: 'kid' })
    expect(opened?.request.escortId).toBe('kid')
    expect(options(opened).map((option) => option.id)).toEqual(['accept', 'session', 'rule', 'decline', 'cancel'])
  })
})

it('shows the edits of the item a file approval refers to', () => {
  const item = { type: 'fileChange', id: 'i', changes: [{ path: '/repo/a', kind: { type: 'add' }, diff: 'x' }, { path: '/repo/b', kind: { type: 'add' }, diff: 'y' }] } as const
  const opened = open('item/fileChange/requestApproval', {}, { item: { ...item, changes: [...item.changes] } })
  expect(opened?.request).toMatchObject({ title: 'Edit a and 1 more', tool: { diffs: [{ path: 'a' }, { path: 'b' }] } })
  expect(open('item/fileChange/requestApproval', {})?.request.title).toBe('Edit files')
})

it('grants exactly the permissions that were asked for', () => {
  const permissions = { network: null, fileSystem: { read: null, write: ['/data'] } }
  const opened = open('item/permissions/requestApproval', { permissions })
  expect(opened?.request.title).toBe('Asks to write to /data')
  expect(opened?.answer({ optionId: 'session' }).result).toEqual({ permissions: { fileSystem: permissions.fileSystem }, scope: 'session' })
  expect(opened?.answer({ optionId: 'decline' }).result).toEqual({ permissions: {}, scope: 'turn' })
})

it('marks free text in answers to questions', () => {
  const opened = open('item/tool/requestUserInput', { questions: [{ id: 'a', question: 'Which?', isOther: true, options: [{ label: 'X' }] }, { id: 'b', question: 'Key?', isSecret: true, options: null }] })
  expect(opened?.request).toMatchObject({ title: '2 questions', questions: [{ allowText: true }, { allowText: true, secret: true }] })
  expect(opened?.answer({ answers: { a: ['X', 'but later'], b: 's3' } }).result).toEqual({ answers: { a: { answers: ['X', 'user_note: but later'] }, b: { answers: ['user_note: s3'] } } })
  expect(opened?.answer({}).result).toEqual({ answers: {} })
})

describe('MCP', () => {
  const method = 'mcpServer/elicitation/request'

  it('gives form values the types of the schema', () => {
    const requestedSchema = { type: 'object', properties: { n: { type: 'integer' }, ok: { type: 'boolean' }, s: { type: 'string' }, empty: { type: 'number' } } }
    const opened = open(method, { serverName: 'demo', mode: 'form', message: 'Fill in', requestedSchema })
    expect(opened?.request).toMatchObject({ kind: 'form', message: 'Fill in', schema: requestedSchema })
    expect(opened?.answer({ optionId: 'accept', answers: { n: '3', ok: 'true', s: '', empty: '' } }).result).toEqual({ action: 'accept', content: { n: 3, ok: true, s: '' }, _meta: null })
    expect(opened?.answer({ optionId: 'decline' }).result).toMatchObject({ action: 'decline', content: null })
    expect(opened?.answer({}).result).toMatchObject({ action: 'decline' })
  })

  it('presents tool approvals as permissions, remembering only as far as offered', () => {
    const opened = open(method, { serverName: 'demo', mode: 'form', _meta: { codex_approval_kind: 'mcp_tool_call', persist: 'session', tool_name: 'echo', tool_params: { a: 1 } } })
    expect(opened?.request).toMatchObject({ kind: 'permission', title: 'Use demo: echo', tool: { input: { a: 1 } } })
    expect(options(opened).map((option) => option.id)).toEqual(['accept', 'session', 'decline'])
    expect(opened?.answer({ optionId: 'session' }).result).toMatchObject({ action: 'accept', _meta: { persist: 'session' } })
  })

  it('leaves kinds it cannot present to be refused', () => {
    expect(open(method, { serverName: 'demo', mode: 'openai/userVerification' })).toBeUndefined()
    expect(open('item/tool/call', {})).toBeUndefined()
  })
})
