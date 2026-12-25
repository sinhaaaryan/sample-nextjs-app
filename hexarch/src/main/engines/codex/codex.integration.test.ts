import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest'
import { createCodexAdapter } from './index'
import { MCP_SERVER, startRig, type Rig } from './testing/harness'
import { call, patch, say, type MockReply } from './testing/mock-responses'

/**
 * Runs the real codex against a scripted model. No account is needed and nothing is spent.
 *
 *   CODEX_BIN=$(which codex) npx vitest run src/main/engines/codex
 */
const binary = process.env.CODEX_BIN
const skip = binary ? undefined : 'set CODEX_BIN to the codex binary to run this'
if (skip) console.warn(`Skipping the tests with the real codex: ${skip}.`)

const PATCH_MODEL = 'gpt-5.5' // Gets its tools directly, apply_patch among them.
const PLAIN_MODEL = 'mock-model' // Unknown to codex, which then offers its most basic set of tools.
const AGENT_MODEL = 'gpt-6.2-sol' // Writes scripts that use the tools, and starts agents that run by themselves.

const shell = (cmd: string, extra: object = {}) => call('exec_command', { cmd, ...extra })
const script = (code: string): MockReply => ({ steps: [{ type: 'custom', name: 'exec', input: code }] })
const addFile = (path: string, content = 'one') => patch(`*** Begin Patch\n*** Add File: ${path}\n+${content}\n*** End Patch\n`)
const slowly = (text: string) => say(text, { chunks: 20, delayMs: 80 })
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

describe.skipIf(skip)(`codex adapter with the real binary${skip ? ` (skipped: ${skip})` : ''}`, { timeout: 60_000 }, () => {
  let rig: Rig

  function useRig(options: Parameters<typeof startRig>[1]) {
    beforeAll(async () => {
      rig = await startRig(binary as string, options)
    }, 60_000)
    afterEach(async () => {
      for (const unit of rig.units.splice(0)) {
        await unit.session?.close()
        expect(unit.violations).toEqual([])
        expect(unit.ended).toBe(unit.turns)
        expect([...unit.requests.keys()]).toEqual([])
        expect(unit.of('tool').filter((item) => item.status === 'running')).toEqual([])
        if (unit.session) expect(unit.events.at(-1)?.type).toBe('closed')
      }
    }, 60_000)
    afterAll(() => rig?.close(), 60_000)
  }

  describe('orders and approvals', () => {
    useRig({ model: PATCH_MODEL })

    it('reports itself', async () => {
      const status = await rig.adapter.probe()
      expect(status).toMatchObject({ id: 'codex', installed: true, signedIn: true })
      expect(status.version).toMatch(/^\d+\.\d+/)
    })

    it('streams text and reasoning over several turns', async () => {
      const unit = await rig.open()
      expect(unit.session.sessionId).toBeTruthy()
      rig.mock.script('talk', [{ steps: [{ type: 'reasoning', summary: 'Let me think' }, { type: 'message', text: 'Hello there, commander.', chunks: 8, delayMs: 60 }] }, say('Second answer.')])
      expect(await unit.run('[[talk]] hi')).toMatchObject({ outcome: 'completed' })
      expect(unit.said).toEqual(['Hello there, commander.'])
      expect(unit.of('thinking').map((item) => item.text)).toEqual(['Let me think'])
      expect(unit.events.filter((event) => event.type === 'transcript' && event.op.op === 'append').length).toBeGreaterThan(2)
      expect(unit.events.filter((event) => event.type === 'usage')).toEqual([{ type: 'usage', delta: { inputTokens: 1000, outputTokens: 50, cachedTokens: 200 } }])
      expect(unit.events.find((event) => event.type === 'context')).toMatchObject({ context: { used: 1050 } })
      await unit.run('and again')
      expect(unit.said).toEqual(['Hello there, commander.', 'Second answer.'])
      expect(unit.turns).toBe(2)
      expect(JSON.stringify(rig.mock.requests.at(-1)?.body.input)).toContain('Hello there, commander.')
    })

    it('sends images', async () => {
      const unit = await rig.open()
      const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg=='
      const from = unit.events.length
      await unit.send('[[image]] look', [{ mediaType: 'image/png', data }])
      await unit.next('turn-ended', undefined, from)
      expect(JSON.stringify(rig.mock.requests.at(-1)?.body.input)).toContain('input_image')
    })

    it('asks before commands: once, for the session, denied with a reason, by rule, stopped', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      rig.mock.script('ask', [shell('touch once'), shell('touch twice'), shell('touch twice'), shell('touch never'), say('ok'), say('ok, understood')])
      const from = unit.events.length
      await unit.send('[[ask]]')
      const first = await unit.answer('permission', { optionId: 'accept' })
      expect(first).toMatchObject({ title: 'Run touch once', tool: { kind: 'command', command: 'touch once', cwd: rig.cwd } })
      expect(first.options.map((option) => option.id)).toEqual(['accept', 'session', 'rule', 'decline', 'cancel'])
      expect(first.options[2]?.label).toContain('touch once')
      await unit.answer('permission', { optionId: 'session' })
      const third = await unit.answer('permission', { optionId: 'decline', message: 'Leave that file alone' })
      expect(third.tool.command).toBe('touch never')
      await unit.next('turn-ended', undefined, from)
      await unit.until(() => !unit.working, 'end')
      expect(existsSync(join(rig.cwd, 'twice'))).toBe(true)
      expect(existsSync(join(rig.cwd, 'never'))).toBe(false)
      expect(unit.of('tool').map((item) => [item.title, item.status])).toEqual([['touch once', 'done'], ['touch twice', 'done'], ['touch twice', 'done'], ['touch never', 'denied']])
      expect(JSON.stringify(rig.mock.requests.at(-1)?.body.input)).toContain('Leave that file alone')

      rig.mock.script('rule', [shell('mkdir a'), shell('mkdir b'), shell('touch stop'), say('not reached')])
      const again = unit.events.length
      await unit.send('[[rule]]')
      const ruled = await unit.request('permission')
      expect(ruled.options.find((option) => option.id === 'rule')?.label).toBe('Always allow `mkdir a`')
      await unit.session.respond(ruled.id, { optionId: 'rule' })
      await unit.until(() => !unit.requests.size, 'answer')
      while (unit.working) {
        await unit.until(() => unit.requests.size > 0 || !unit.working, 'request or end')
        const open = [...unit.requests.values()][0]
        if (open?.kind === 'permission') await unit.session.respond(open.id, { optionId: open.tool.command === 'mkdir b' ? 'accept' : 'cancel' })
      }
      expect(await unit.next('turn-ended', undefined, again)).toMatchObject({ outcome: 'interrupted' })
      expect(existsSync(join(rig.cwd, 'stop'))).toBe(false)
      await expect(unit.session.respond(ruled.id, { optionId: 'accept' })).rejects.toThrow('no longer open')
    })

    it('asks before edits, showing them', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      rig.mock.script('edit', [addFile('notes.md'), patch('*** Begin Patch\n*** Update File: notes.md\n@@\n-one\n+two\n*** End Patch\n'), addFile('refused.md'), say('done')])
      const from = unit.events.length
      await unit.send('[[edit]]')
      const request = await unit.answer('permission', { optionId: 'session' })
      expect(request).toMatchObject({ title: 'Edit notes.md', tool: { kind: 'edit', diffs: [{ path: 'notes.md', status: 'added', insertions: 1, patch: '@@ -0,0 +1,1 @@\n+one\n' }] } })
      expect((await unit.answer('permission', { optionId: 'decline' })).title).toBe('Edit refused.md')
      expect(await unit.next('turn-ended', undefined, from)).toMatchObject({ outcome: 'completed' })
      expect(readFileSync(join(rig.cwd, 'notes.md'), 'utf8')).toBe('two\n')
      expect(existsSync(join(rig.cwd, 'refused.md'))).toBe(false)
      expect(unit.of('tool').map((item) => item.status)).toEqual(['done', 'done', 'denied'])
    })

    it('edits freely and asks to leave the sandbox in the edits stance', async () => {
      const unit = await rig.open()
      rig.mock.script('free', [addFile('free.md'), shell('echo x > free.txt; cat free.txt'), shell('touch elsewhere', { sandbox_permissions: 'require_escalated', justification: 'May I?' }), say('done')])
      const from = unit.events.length
      await unit.send('[[free]]')
      expect((await unit.answer('permission', { optionId: 'accept' })).reason).toBe('May I?')
      await unit.next('turn-ended', undefined, from)
      expect(unit.of('tool').map((item) => [item.kind, item.status])).toEqual([['edit', 'done'], ['command', 'done'], ['command', 'done']])
      expect(unit.of('tool')[1]?.output).toBe('x\n')
    })

    it('warns about what an approval does not show', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      const escalated = { sandbox_permissions: 'require_escalated', justification: 'May I?' }
      writeFileSync(join(rig.cwd, 'taken.md'), 'old\n')
      writeFileSync(join(rig.cwd, 'from.md'), 'a\n')
      writeFileSync(join(rig.home, 'outside.md'), 'a\n')
      symlinkSync(join(rig.home, 'outside.md'), join(rig.cwd, 'link.md'))
      rig.mock.script('warn', [
        shell('touch plain'),
        shell('touch out', escalated),
        shell("cat > out <<'E'\nx\nE", escalated),
        addFile('taken.md', 'new'),
        patch('*** Begin Patch\n*** Update File: from.md\n*** Move to: taken.md\n@@\n-a\n+b\n*** End Patch\n'),
        patch('*** Begin Patch\n*** Update File: link.md\n@@\n-a\n+b\n*** End Patch\n'),
        say('done'),
      ])
      const seen: unknown[] = []
      await unit.send('[[warn]]')
      while (unit.working) {
        await unit.until(() => unit.requests.size > 0 || !unit.working, 'request or end')
        const request = [...unit.requests.values()][0]
        if (request?.kind !== 'permission') continue
        seen.push([request.title, request.tool.warnings ?? [], ...(request.tool.diffs ?? []).map((diff) => `${diff.status} +${diff.insertions} -${diff.deletions}`)])
        await unit.session.respond(request.id, { optionId: 'accept' })
      }
      const outside = ['Runs outside the sandbox.']
      expect(seen).toEqual([
        ['Run touch plain', []],
        ['Run touch out', outside],
        ["Run cat > out <<'E'…", outside],
        ['Edit taken.md', [], 'modified +1 -1'],
        ['Edit taken.md', ['Moves from.md to taken.md.', 'Replaces taken.md, which already exists.'], 'renamed +1 -1'],
        ['Edit link.md', [`link.md leads through a link to ${join(rig.home, 'outside.md')}.`], 'modified +1 -1'],
      ])
    })

    it('never asks in the full stance, switched to while running', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      await unit.session.configure({ stance: 'full' })
      rig.mock.script('full', [shell('touch full'), addFile('full.md'), say('done')])
      expect(await unit.run('[[full]]')).toMatchObject({ outcome: 'completed' })
      expect(unit.events.some((event) => event.type === 'request')).toBe(false)
      expect(existsSync(join(rig.cwd, 'full.md'))).toBe(true)
    })

    it('steers a running turn', async () => {
      const unit = await rig.open()
      rig.mock.script('steer', [slowly('a long message that takes a while'), say('Changed course.')])
      await unit.send('[[steer]]')
      await unit.until(() => unit.said.length > 0, 'text')
      await unit.session.configure({ effort: 'low' })
      await unit.send('go left instead')
      await unit.until(() => !unit.working, 'end')
      expect(unit.turns).toBe(1)
      expect(unit.said.at(-1)).toBe('Changed course.')
    })

    it('does not lose orders sent around the end of a turn', async () => {
      const unit = await rig.open()
      rig.mock.script('race', Array.from({ length: 40 }, (_, index) => say(`answer ${index}`)))
      for (let round = 0; round < 8; round++) {
        await unit.send(`[[race]] order ${round}`)
        await pause(round * 12)
      }
      await unit.until(() => !unit.working, 'end')
      await pause(300)
      await unit.until(() => !unit.working, 'end')
      const seen = JSON.stringify(rig.mock.requests.at(-1)?.body.input)
      for (let round = 0; round < 8; round++) expect(seen).toContain(`order ${round}`)
    })

    it('interrupts text, a command and an open request, then carries on', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      rig.mock.script('stop', [slowly('this will not be finished in time')])
      await unit.send('[[stop]]')
      await unit.until(() => unit.said.length > 0, 'text')
      await unit.session.interrupt()
      expect(unit.working).toBe(false)
      expect(unit.events.filter((event) => event.type === 'turn-ended')).toMatchObject([{ outcome: 'interrupted' }])

      rig.mock.script('pending', [shell('touch pending'), say('no')])
      await unit.send('[[pending]]')
      await unit.request('permission')
      await unit.session.interrupt()
      expect(unit.requests.size).toBe(0)
      expect(existsSync(join(rig.cwd, 'pending'))).toBe(false)

      await unit.session.configure({ stance: 'edits' })
      rig.mock.script('sleeping', [shell('sleep 0.3; echo up; sleep 60'), say('no')])
      await unit.send('[[sleeping]]')
      await unit.until(() => unit.of('tool').some((item) => item.output?.includes('up')), 'output')
      await unit.session.interrupt()
      expect((await unit.session.act('terminals', {})).markdown).toContain('sleep 60')
      await unit.session.act('terminals-stop', {})

      await unit.session.interrupt() // Nothing is running; not an error.
      rig.mock.script('on', [say('Back at it.')])
      expect(await unit.run('[[on]]')).toMatchObject({ outcome: 'completed' })
      expect(unit.said.at(-1)).toBe('Back at it.')
    })

    it('reports failed turns with a readable reason', async () => {
      const unit = await rig.open()
      rig.mock.script('fail', [{ httpStatus: 400, body: { error: { message: 'bad thing' } } }, { httpStatus: 401, body: { error: { message: 'bad key' } } }, say('fine')])
      expect(await unit.run('[[fail]]')).toEqual({ type: 'turn-ended', outcome: 'error', error: 'bad thing', durationMs: expect.any(Number) })
      expect((await unit.run('again')).error).toContain('codex login')
      expect(await unit.run('again')).toMatchObject({ outcome: 'completed' })
    })

    it('keeps two threads apart', async () => {
      const [left, right] = await Promise.all([rig.open({ config: { stance: 'ask' } }), rig.open({ config: { stance: 'ask' } })])
      rig.mock.script('left', [talkThenTouch('left left left left left', 'left'), say('left done')])
      rig.mock.script('right', [talkThenTouch('right right right right', 'right'), say('right done')])
      await Promise.all([left.send('[[left]]'), right.send('[[right]]')])
      expect((await left.answer('permission', { optionId: 'accept' })).tool.command).toBe('touch left')
      await left.until(() => !left.working, 'end')
      expect((await right.request('permission')).tool.command).toBe('touch right')
      expect(right.working).toBe(true)
      await right.session.interrupt()
      expect(JSON.stringify(left.events)).not.toContain('right')
      expect(JSON.stringify(right.events)).not.toContain('left')
      expect(left.said).toEqual(['left left left left left', 'left done'])
    })

    it('survives the server being killed in a turn', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      const idle = await rig.open()
      rig.mock.script('crash', [say('before'), shell('touch crash'), say('no')])
      await unit.run('[[crash]]')
      await unit.send('go on')
      await unit.request('permission')
      killServer()
      const closed = await unit.next('closed')
      expect(closed.error).toContain('stopped unexpectedly')
      expect(unit.events.filter((event) => event.type === 'turn-ended').at(-1)).toMatchObject({ outcome: 'error' })
      await idle.next('closed')
      expect(idle.turns).toBe(0)
      await expect(unit.send('hello?')).rejects.toThrow('closed')

      const back = await rig.open({ resume: unit.session.sessionId })
      expect(back.session.sessionId).toBe(unit.session.sessionId)
      rig.mock.script('back', [say('I am back.')])
      await back.run('[[back]]')
      expect(JSON.stringify(rig.mock.requests.at(-1)?.body.input)).toContain('before')
    })

    it('resumes after a restart, lists and reads sessions', async () => {
      const unit = await rig.open({ title: 'Named by hand' })
      rig.mock.script('past', [{ steps: [{ type: 'reasoning', summary: 'Hm' }, { type: 'function', name: 'exec_command', args: { cmd: 'echo past' } }] }, addFile('past.md'), say('Past answer.'), say('Newer answer.')])
      const orderId = await unit.send('[[past]] do it')
      await unit.until(() => !unit.working, 'end')
      const live = [...unit.items.values()]
      const sessionId = unit.session.sessionId as string
      await unit.session.close()
      await rig.restart()

      const sessions = await rig.adapter.listSessions(rig.cwd)
      expect(sessions.find((session) => session.sessionId === sessionId)).toMatchObject({ engine: 'codex', title: 'Named by hand', cwd: rig.cwd })
      const past = await rig.adapter.readSession(sessionId, rig.cwd)
      expect(past[0]).toMatchObject({ type: 'user', id: orderId, text: '[[past]] do it', via: 'history' })
      const shape = (items: typeof live) => items.map((item) => [item.type, 'text' in item ? item.text : 'title' in item ? item.title : ''])
      expect(shape(past.slice(1, -1))).toEqual(shape(live))
      expect(past.at(-1)).toMatchObject({ type: 'turn-end', outcome: 'completed' })

      const resumed = await rig.open({ resume: sessionId })
      await resumed.run('more')
      expect(resumed.said).toEqual(['Newer answer.'])
      expect(resumed.events.filter((event) => event.type === 'usage')).toHaveLength(1)
      expect(await rig.adapter.terminalCommand({ sessionId, cwd: rig.cwd })).toMatchObject({ file: binary, args: ['resume', sessionId] })
    })

    it('starts over when the session to resume is gone', async () => {
      const unit = await rig.open({ resume: randomUUID() })
      expect(unit.of('notice')).toHaveLength(1)
      expect(await unit.run('hi')).toMatchObject({ outcome: 'completed' })
    })

    it('compacts, forks, rewinds and archives', async () => {
      const unit = await rig.open()
      rig.mock.script('acts', [say('one'), say('two'), say('three')])
      await unit.run('[[acts]] first')
      const second = await unit.send('second')
      await unit.until(() => unit.ended === 2, 'end')
      await unit.run('third')

      const whole = await unit.session.act('fork', {})
      const part = await unit.session.act('fork', { checkpoint: second })
      const forked = await rig.open({ resume: part.forkedSessionId })
      await forked.run('[[forked]] on the fork')
      expect(await said(whole.forkedSessionId)).toEqual(['one', 'two', 'three'])
      expect(await said(part.forkedSessionId)).toEqual(['one', 'Nothing more to do.'])

      await expect(unit.session.act('rewind', { checkpoint: randomUUID() })).rejects.toThrow('not part of')
      expect(await unit.session.act('rewind', { checkpoint: second })).toMatchObject({ rewoundToItemId: second })
      expect(await said(unit.session.sessionId)).toEqual(['one'])
      expect(await unit.run('after the rewind')).toMatchObject({ outcome: 'completed' })

      const from = unit.events.length
      rig.mock.script('acts', [say('A summary.')])
      await unit.session.act('compact', {})
      expect(await unit.next('turn-ended', undefined, from)).toMatchObject({ outcome: 'completed' })
      expect(unit.of('compaction')).toHaveLength(1)
      await unit.send('/compact')
      await unit.until(() => unit.of('compaction').length === 2 && !unit.working, 'second compaction')

      const { sessionId } = unit.session
      await unit.session.act('archive', {})
      await unit.next('closed')
      const back = await rig.open({ resume: sessionId })
      expect(back.session.sessionId).toBe(sessionId)
    })

    it('runs a command, a goal and a rename', async () => {
      const unit = await rig.open()
      await unit.session.act('shell', { command: 'echo shell | tr a-z A-Z' })
      await unit.until(() => unit.ended === 1, 'end')
      expect(unit.of('tool')).toMatchObject([{ title: 'echo shell | tr a-z A-Z', output: 'SHELL\n', status: 'done' }])
      expect(await unit.session.act('rename', { name: 'New name' })).toEqual({ message: 'Session renamed.' })
      await expect(unit.session.act('rename', { name: ' ' })).rejects.toThrow('Name is missing')
      await expect(unit.session.act('nonsense', {})).rejects.toThrow('does not offer')

      rig.mock.script('goal', [slowly('getting there, step by step, slowly')])
      await unit.session.act('goal-set', { objective: '[[goal]] all green' })
      await unit.until(() => unit.said.length > 0, 'text')
      expect((await unit.session.features()).actions.map((action) => action.id)).toEqual(expect.arrayContaining(['goal-pause', 'goal-clear']))
      await unit.session.interrupt()
      await pause(1500)
      expect(unit.working).toBe(false)
      expect((await unit.session.features()).actions.map((action) => action.id)).toContain('goal-resume')
      await unit.send('/goal clear')
      await unit.until(() => unit.of('notice').some((item) => item.text === 'Goal cleared.'), 'notice')
      expect(unit.working).toBe(false)
    })

    it('ends a turn for goals that start none', async () => {
      const unit = await rig.open({ config: { stance: 'plan' } })
      rig.mock.script('later', [say('On it.', { chunks: 20, delayMs: 60 })])
      expect(await unit.run('/goal [[later]] all green')).toMatchObject({ outcome: 'completed' })
      expect(unit.said).toEqual([])
      expect(await unit.run('/goal clear')).toMatchObject({ outcome: 'completed' })
      expect(unit.turns).toBe(2)
    })

    it('describes its features without asking the model', async () => {
      mkdirSync(join(rig.cwd, '.agents/skills/deploy'), { recursive: true })
      writeFileSync(join(rig.cwd, '.agents/skills/deploy/SKILL.md'), '---\nname: deploy\ndescription: Deploys it\n---\nHow to deploy')
      await rig.restart()
      const before = rig.mock.requests.length
      const features = await rig.adapter.features(rig.cwd)
      expect(features.models.find((model) => model.isDefault)).toMatchObject({ id: PATCH_MODEL, efforts: expect.arrayContaining(['low', 'high']) })
      expect(features.stances.map((stance) => [stance.id, stance.available])).toEqual([['plan', true], ['ask', true], ['edits', true], ['auto', true], ['full', true]])
      expect(features.commands).toEqual(expect.arrayContaining([expect.objectContaining({ name: '/review' }), { name: '$deploy', description: 'Deploys it' }]))
      const unit = await rig.open()
      const { actions } = await unit.session.features()
      expect(actions.map((action) => action.id)).toEqual(expect.arrayContaining(['compact', 'fork', 'review', 'rewind', 'shell', 'goal-set', 'mcp-reload', 'sign-in', 'archive']))
      expect(await unit.session.act('skill-toggle', { skill: 'deploy' })).toEqual({ message: 'deploy is now off.' })
      expect((await unit.session.features()).commands.map((command) => command.name)).not.toContain('$deploy')
      expect(rig.mock.requests.length).toBe(before)
    })

    it('changes model and effort', async () => {
      const unit = await rig.open()
      await unit.session.configure({ model: AGENT_MODEL, effort: 'high' })
      await unit.run('hi')
      expect(rig.mock.requests.at(-1)?.body).toMatchObject({ model: AGENT_MODEL, reasoning: { effort: 'high' } })
      await unit.session.configure({ model: undefined, effort: undefined })
      await unit.run('hi')
      expect(rig.mock.requests.at(-1)?.body).toMatchObject({ model: PATCH_MODEL })
      expect(unit.events.filter((event) => event.type === 'config')).toEqual([])

      await unit.session.close()
      const reopened = await rig.open({ resume: unit.session.sessionId, config: { stance: 'full', model: AGENT_MODEL } })
      await reopened.run('hi')
      expect(rig.mock.requests.at(-1)?.body).toMatchObject({ model: AGENT_MODEL })
      expect(reopened.events.filter((event) => event.type === 'config')).toEqual([])
    })
  })

  describe('reviews', () => {
    useRig({ model: PATCH_MODEL })

    it('reviews, once per target, and can be interrupted', async () => {
      const git = (...args: string[]) => execFileSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.com', ...args], { cwd: rig.cwd })
      git('init', '-q', '-b', 'main')
      git('commit', '-q', '--allow-empty', '-m', 'start')
      writeFileSync(join(rig.cwd, 'f'), 'x')
      const sha = git('rev-parse', 'HEAD').toString().trim()
      const unit = await rig.open()
      const findings = JSON.stringify({ findings: [], overall_correctness: 'patch is correct', overall_explanation: 'Looks good.', overall_confidence_score: 1 })
      rig.mock.script('begin', [say('ready'), ...Array.from({ length: 5 }, () => say(findings))])
      await unit.run('[[begin]]')
      const targets = [{ target: 'uncommitted' }, { target: 'branch', detail: 'main' }, { target: 'commit', detail: sha }, { target: 'custom', detail: '[[begin]] naming' }]
      for (const [index, args] of targets.entries()) {
        await unit.session.act('review', args as Record<string, string>)
        await unit.until(() => unit.ended === index + 2, `end of review ${index}`)
      }
      expect(unit.events.filter((event) => event.type === 'turn-ended').every((event) => event.outcome === 'completed')).toBe(true)
      expect(unit.of('notice').filter((item) => item.text.startsWith('Reviewing'))).toHaveLength(4)

      rig.mock.script('begin', [slowly('a review that goes on for a while')])
      const reviews = rig.mock.requests.length
      await unit.send('/review [[begin]] slowly')
      await unit.until(() => unit.working, 'turn')
      while (rig.mock.requests.length === reviews) await pause(20)
      await expect(unit.send('one more thing')).rejects.toThrow('cannot take a message')
      const started = Date.now()
      await unit.session.interrupt()
      expect(Date.now() - started).toBeLessThan(5000)
      expect(unit.working).toBe(false)
      expect(await unit.run('still there?')).toMatchObject({ outcome: 'completed' })
    })
  })

  describe('planning, questions, MCP and permissions', () => {
    useRig({
      model: PLAIN_MODEL,
      config: `[mcp_servers.demo]\ncommand = "node"\nargs = ["${MCP_SERVER}"]\n[mcp_servers.broken]\ncommand = "hexarch-no-such-command"\n[tools.update_plan]\nenabled = true`,
      features: ['exec_permission_approvals', 'request_permissions_tool'],
    })

    const plan = say('Here it is\n<proposed_plan>\n# Plan\n- step 1\n</proposed_plan>', { chunks: 6 })

    it('plans, revises and implements', async () => {
      const unit = await rig.open({ config: { stance: 'plan' } })
      rig.mock.script('plan', [plan, plan, addFileByShell('built'), say('Built.')])
      expect(await unit.run('[[plan]] a thing')).toMatchObject({ outcome: 'completed' })
      expect(unit.of('plan')).toMatchObject([{ text: '# Plan\n- step 1' }])
      const request = await unit.answer('plan', { optionId: 'keep', message: 'Smaller steps' })
      expect(request).toMatchObject({ plan: '# Plan\n- step 1', standing: true })
      expect(request.options.map((option) => option.id)).toEqual(['edits', 'ask', 'auto', 'keep'])
      await unit.until(() => unit.ended === 2, 'second plan')
      await unit.answer('plan', { optionId: 'edits' })
      await unit.until(() => unit.ended === 3, 'implementation')
      expect(unit.events).toContainEqual({ type: 'config', patch: { stance: 'edits' } })
      expect(existsSync(join(rig.cwd, 'built'))).toBe(true)
      expect(unit.said.at(-1)).toBe('Built.')
    })

    it('drops a plan offer when something else is ordered', async () => {
      const unit = await rig.open({ config: { stance: 'plan' } })
      rig.mock.script('drop', [plan, say('ok')])
      await unit.run('[[drop]]')
      const { id } = await unit.request('plan')
      await unit.send('forget it')
      expect(unit.events).toContainEqual({ type: 'request-resolved', requestId: id })
      await unit.until(() => unit.ended === 2, 'end')
    })

    it('passes on questions', async () => {
      const unit = await rig.open({ config: { stance: 'plan' } })
      const question = { id: 'db', header: 'DB', question: 'Which database?', options: [{ label: 'Postgres', description: 'x' }, { label: 'SQLite', description: 'y' }] }
      rig.mock.script('ask', [call('request_user_input', { questions: [question] }, 'message_user'), say('Good to know.')])
      await unit.send('[[ask]]')
      const asked = await unit.answer('question', { answers: { db: ['SQLite', 'small team'] } })
      expect(asked).toMatchObject({ title: 'Which database?', questions: [{ id: 'db', allowText: true }] })
      await unit.until(() => !unit.working, 'end')
      expect(JSON.stringify(rig.mock.requests.at(-1)?.body.input)).toContain('user_note: small team')
    })

    it('passes on forms, MCP approvals, permissions and todos', async () => {
      const unit = await rig.open()
      rig.mock.script('tools', [
        call('echo', { text: 'yo' }, 'mcp__demo'),
        call('echo', { text: 'yo again' }, 'mcp__demo'),
        call('ask_form', {}, 'mcp__demo'),
        call('ask_url', {}, 'mcp__demo'),
        call('update_plan', { plan: [{ step: 'one', status: 'completed' }, { step: 'two', status: 'in_progress' }] }),
        call('request_permissions', { reason: 'need it', permissions: { network: { enabled: true }, file_system: { write: ['/opt/zzz'] } } }),
        { steps: [{ type: 'web_search', query: 'weather' }, { type: 'message', text: 'found' }] },
      ])
      await unit.send('[[tools]]')
      const tool = await unit.answer('permission', { optionId: 'session' })
      expect(tool).toMatchObject({ title: 'Use demo: echo', tool: { kind: 'mcp', input: { text: 'yo' } } })
      const form = await unit.answer('form', { optionId: 'accept', answers: { region: 'eu', dryRun: 'true' } })
      expect(form).toMatchObject({ message: 'Where should this deploy?', schema: { required: ['region'] } })
      expect(await unit.answer('form', { optionId: 'decline' })).toMatchObject({ url: 'https://example.com/auth' })
      const access = await unit.answer('permission', { optionId: 'turn' })
      expect(access.title).toBe('Asks to use the network and write to /opt/zzz')
      await unit.until(() => !unit.working, 'end')
      expect(unit.events).toContainEqual({ type: 'todos', todos: [{ id: '0', text: 'one', status: 'done' }, { id: '1', text: 'two', status: 'active' }] })
      expect(unit.of('tool').find((item) => item.kind === 'web')?.title).toBe('weather')
      const sent = JSON.stringify(rig.mock.requests.at(-1)?.body.input)
      expect(sent.replaceAll('\\', '')).toContain('"content":{"region":"eu","dryRun":true}')
      expect(sent.replaceAll('\\', '')).toContain('"action":"decline"')
      expect(unit.of('notice').some((item) => item.text.includes('broken'))).toBe(true)

      const { mcpServers } = await unit.session.features()
      expect(mcpServers).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'demo', status: 'connected', tools: 3 }), expect.objectContaining({ name: 'broken', status: 'failed' })]))
      expect(await unit.session.act('mcp-reload', {})).toEqual({ message: 'MCP servers reloaded.' })
    })

    it('follows a subagent that is waited for', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      rig.mock.script('child', [{ steps: [{ type: 'reasoning', summary: 'child thinks' }, { type: 'function', name: 'exec_command', args: { cmd: 'touch child' } }] }, say('child finished')])
      rig.mock.script('parent', [call('spawn_agent', { message: '[[child]] do the thing', agent_type: 'default' }, 'multi_agent_v1'), say('spawned', { chunks: 4, delayMs: 400 })])
      await unit.send('[[parent]]')
      const request = await unit.answer('permission', { optionId: 'accept' })
      expect(request.escortId).toBeTruthy()
      await unit.next('escort', ({ escort }) => escort.status === 'done')
      await unit.until(() => !unit.working, 'end')
      const items = [...unit.items.values()].filter((item) => item.escortId === request.escortId)
      expect(items.map((item) => item.type)).toEqual(['thinking', 'tool', 'assistant'])
      expect(unit.said[0]).toBe('spawned')
    })
  })

  describe('agents that run by themselves, auto-review', () => {
    useRig({ model: AGENT_MODEL })

    it('follows them, and stops them with their parent', async () => {
      const unit = await rig.open({ config: { stance: 'ask' } })
      rig.mock.script('kid', [script('text(await tools.exec_command({cmd:"touch kid"}))'), say('kid finished')])
      rig.mock.script('boss', [
        call('spawn_agent', { message: '[[kid]] do the thing', task_name: 'helper', fork_turns: 'none' }, 'collaboration'),
        call('wait_agent', { timeout_ms: 10_000 }, 'collaboration'),
        say('all done', { chunks: 2, delayMs: 200 }),
      ])
      await unit.send('[[boss]]')
      const request = await unit.answer('permission', { optionId: 'accept' })
      await unit.next('escort', ({ escort }) => escort.id === request.escortId && escort.name === 'helper' && escort.status === 'done')
      await unit.until(() => unit.said.includes('all done') && !unit.working, 'end')

      rig.mock.script('kid', [script('text(await tools.exec_command({cmd:"touch kid2"}))')])
      rig.mock.script('boss', [call('spawn_agent', { message: '[[kid]] again', task_name: 'other', fork_turns: 'none' }, 'collaboration'), call('wait_agent', { timeout_ms: 20_000 }, 'collaboration')])
      const from = unit.events.length
      await unit.send('[[boss]] once more')
      await unit.request('permission')
      await unit.session.interrupt()
      await unit.next('escort', ({ escort }) => escort.status === 'stopped', from)
      await unit.until(() => unit.requests.size === 0, 'request to be resolved')
    })

    it('answers questions that do not block', async () => {
      const unit = await rig.open()
      rig.mock.script('later', [call('request_user_input_async', { questions: [{ title: 'Which color?', options: ['red', 'blue'] }] }), say('Went ahead.'), say('Blue it is.')])
      await unit.run('[[later]]')
      const request = await unit.answer('question', { answers: { 0: ['blue'] } })
      expect(request.standing).toBe(true)
      expect(request.questions).toMatchObject([{ text: 'Which color?', options: [{ label: 'red' }, { label: 'blue' }] }])
      await unit.until(() => unit.ended === 2, 'end')
      expect(unit.said.at(-1)).toBe('Blue it is.')
    })

    it('lets the reviewer decide, and the user overrule it', async () => {
      const unit = await rig.open({ config: { stance: 'auto' } })
      const escalate = (file: string) => script(`text(await tools.exec_command({cmd:"touch ${file}",sandbox_permissions:"require_escalated",justification:"ok?"}))`)
      const verdict = (outcome: string) => say(JSON.stringify({ risk_level: outcome === 'deny' ? 'high' : 'low', user_authorization: 'low', outcome, rationale: 'because' }))
      rig.mock.script('auto', [escalate('allowed'), verdict('allow'), escalate('denied'), verdict('deny'), say('done')])
      await unit.run('[[auto]]')
      expect(unit.events.some((event) => event.type === 'request')).toBe(false)
      expect(existsSync(join(rig.cwd, 'allowed'))).toBe(true)
      expect(existsSync(join(rig.cwd, 'denied'))).toBe(false)
      expect(unit.of('notice').map((item) => item.text)).toEqual(['Auto-review blocked `touch denied`. because'])
      const overrule = async () => (await unit.session.features()).actions.find((action) => action.id.startsWith('approve-denied:'))
      const offer = await overrule()
      expect(offer).toMatchObject({ danger: true, description: expect.stringContaining('`touch denied`') })
      await expect(unit.session.act('approve-denied:other', {})).rejects.toThrow('no longer the last thing')
      expect((await unit.session.act(offer!.id, {})).message).toBeTruthy()
      expect(await overrule()).toBeUndefined()
    })
  })

  describe('accounts', () => {
    useRig({ model: PATCH_MODEL, signedOut: true })

    it('says when it is signed out, signs in with a key and out again', async () => {
      expect(await rig.adapter.probe()).toMatchObject({ installed: true, signedIn: false, fix: 'codex login' })
      const unit = await rig.open()
      const signIn = (await unit.session.features()).actions.find((action) => action.id === 'sign-in')
      expect(signIn?.args?.find((arg) => arg.name === 'apiKey')?.type).toBe('secret')
      await expect(unit.session.act('sign-in', { method: 'apiKey' })).rejects.toThrow('API key is missing')
      expect(await unit.session.act('sign-in', { method: 'apiKey', apiKey: 'not-a-real-key' })).toEqual({ message: 'Signed in to Codex.' })
      expect(await rig.adapter.probe()).toMatchObject({ signedIn: true })
      expect((await unit.session.features()).account).toEqual({ label: 'API key' })
      await unit.session.act('sign-out', {})
      expect(await rig.adapter.probe()).toMatchObject({ signedIn: false })
    })

    it('says when it is missing or broken', async () => {
      const probe = (path: string | undefined) => createCodexAdapter({ resolveBinary: async () => path, env: async () => ({ PATH: process.env.PATH ?? '' }), log: () => {} }).probe()
      expect(await probe(undefined)).toMatchObject({ installed: false, fix: 'npm install -g @openai/codex' })
      expect(await probe('/nowhere/codex')).toMatchObject({ problem: expect.stringContaining('does not run') })
    })
  })

  const talkThenTouch = (text: string, file: string): MockReply => ({
    steps: [{ type: 'message', text, chunks: 20, delayMs: 60 }, { type: 'function', name: 'exec_command', args: { cmd: `touch ${file}` } }],
  })
  const addFileByShell = (name: string) => shell(`echo x > ${name}`)

  async function said(sessionId: string | undefined): Promise<string[]> {
    const items = await rig.adapter.readSession(sessionId as string, rig.cwd)
    return items.flatMap((item) => (item.type === 'assistant' ? [item.text] : []))
  }
})

/** The npm launcher runs the real server as a child, which is the one to kill. */
function killServer(): void {
  const processes = execFileSync('ps', ['-eo', 'pid,ppid,args'], { encoding: 'utf8' }).split('\n').slice(1).map((line) => line.trim().split(/\s+/))
  const mine = new Set([String(process.pid)])
  const servers = processes.filter(([pid, ppid, ...args]) => mine.has(ppid as string) && args.includes('app-server') && mine.add(pid as string))
  const native = processes.filter(([, ppid, ...args]) => servers.some(([pid]) => pid === ppid) && args.includes('app-server'))
  const targets = native.length ? native : servers
  if (!targets.length) throw new Error('No server found')
  for (const [pid] of targets) process.kill(Number(pid), 'SIGKILL')
}
