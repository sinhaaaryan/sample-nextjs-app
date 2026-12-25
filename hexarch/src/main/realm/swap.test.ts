import { afterEach, describe, expect, it } from 'vitest'
import { Bench, cleanUp, git, pause, temporaryRepo, until, write } from './test-realm'

afterEach(cleanUp)

describe('unit.swap', () => {
  it('moves a working unit, keeping who it is and what it was doing', async () => {
    const bench = await Bench.start(temporaryRepo())
    const { id, session } = await bench.working('Fix the login page, but leave the API alone', { config: { stance: 'edits', model: 'opus', effort: 'high' } })
    session.emit({ type: 'todos', todos: [{ id: '1', text: 'Fix the test', status: 'active' }] })
    session.tool('npm run e2e', { status: 'running' })
    session.ask('rm -rf dist')
    await bench.order(id, 'then lint', 'queue')
    const before = bench.unit(id)

    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    expect(session.interrupts).toBe(1)
    expect(session.closed).toBe(true)
    expect(bench.loops()).toEqual([])
    const after = bench.unit(id)
    expect(after).toMatchObject({
      name: before.name, hex: before.hex, cwd: before.cwd, todos: before.todos, queue: before.queue, engine: 'codex', status: 'idle', config: { stance: 'edits' },
    })
    expect(after.config.model).toBeUndefined()
    expect(after.tenures).toMatchObject([{ engine: 'claude', sessionId: session.sessionId, endedAt: expect.any(Number) }, { engine: 'codex', sessionId: 'codex-session-1' }])
    expect(bench.codex.last.sent).toEqual([])
    expect((await bench.transcript(id)).at(-1)).toMatchObject({ type: 'handoff', from: 'claude', to: 'codex' })

    await bench.order(id, 'Carry on, but use tabs')
    const next = bench.codex.last
    await until(() => next.sent.length === 1)
    for (const part of ['leave the API alone', 'Running Bash: npm run e2e', 'not answered: rm -rf dist', '[~] Fix the test', 'Branch main', 'Carry on, but use tabs']) expect(next.texts[0]).toContain(part)
    expect((await bench.transcript(id)).findLast((i) => i.type === 'user')).toMatchObject({ text: 'Carry on, but use tabs' })
    await bench.order(id, 'and semicolons')
    await until(() => next.sent.length === 2)
    expect(next.texts[1]).toBe('and semicolons')
    session.finish('ghost')
    expect(bench.loops()).toEqual([])
  })

  it('carries on at once when asked to, with the settings given', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Shall I?')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex', config: { model: 'gpt', stance: 'auto' }, carryOn: true })
    await until(() => bench.codex.last.sent.length === 1)
    expect(bench.codex.last.texts[0]).toMatch(/^# Handoff[\s\S]*Carry on with the work/)
    expect(bench.codex.last.options.config).toMatchObject({ model: 'gpt', stance: 'auto' })
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id).objective).toBe('Fix the login page')
  })

  it('resumes the old session on the way back and briefs only what came since', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Early secret')
    session.finish('Done.')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await bench.order(id, 'Later wish')
    await until(() => bench.codex.last.running)
    bench.codex.last.finish('Codex was here.')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'claude' })
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
    await bench.order(id, 'Go')
    await until(() => bench.claude.last.sent.length === 1)
    const [text] = bench.claude.last.texts
    expect(text).toContain('Later wish')
    expect(text).toContain('Codex was here.')
    expect(text).not.toContain('Early secret')
  })

  it('says nothing on the way back when nothing happened, and tells all to an engine that never heard its first brief', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Early wish')
    session.finish('Done.')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'claude' })
    await bench.order(id, 'Go')
    await until(() => bench.claude.last.sent.length === 1)
    expect(bench.claude.last.texts).toEqual(['Go'])
    bench.claude.last.finish('ok')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await bench.order(id, 'Now')
    await until(() => bench.codex.last.sent.length === 1)
    expect(bench.codex.last.texts[0]).toContain('Early wish')
  })

  it('starts over with a full brief when the old session is gone', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Early wish')
    session.finish('Done.')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await bench.order(id, 'x')
    await until(() => bench.codex.last.running)
    bench.codex.last.finish('ok')
    bench.claude.onOpen = (s) => (s.options.resume ? Promise.reject(new Error('no such session')) : undefined)
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'claude', carryOn: true })
    await until(() => bench.claude.last.sent.length === 1)
    expect(bench.claude.last.options.resume).toBeUndefined()
    expect(bench.claude.last.texts[0]).toContain('Early wish')
  })

  it.each([
    ['fails', () => Promise.reject(new Error('not signed in'))],
    ['hangs', () => new Promise<void>(() => {})],
  ])('goes back when the new engine %s', async (_, onOpen) => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Fix it', { config: { stance: 'edits', model: 'opus' } })
    const before = bench.unit(id)
    bench.codex.onOpen = onOpen
    const swap = bench.realm.execute({ type: 'unit.swap', unitId: id, engine: 'codex' })
    expect(await swap).toMatchObject({ ok: false, error: expect.stringMatching(/^Ada stays with Claude Code: Codex could not take over/) })
    expect(bench.unit(id)).toMatchObject({ engine: 'claude', config: before.config, tenures: before.tenures, status: 'dormant' })
    expect(bench.unit(id).tenures[0]).not.toHaveProperty('endedAt')
    expect((await bench.transcript(id)).some((item) => item.type === 'handoff')).toBe(false)
    expect(bench.loops()).toMatchObject([{ kind: 'error', title: 'Ada could not move to Codex and has stopped' }])
    await bench.order(id, 'go on')
    await until(() => bench.claude.last.sent.length === 1 && bench.claude.sessions.length === 2)
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
    expect(bench.claude.last.texts).toEqual(['go on'])
  })

  it('leaves an idle unit exactly as it was when the swap fails', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.finish('Done.')
    bench.codex.onOpen = () => { throw new Error('no') }
    await bench.fails({ type: 'unit.swap', unitId: id, engine: 'codex' })
    expect(bench.kinds()).toEqual(['report'])
  })

  it('takes orders given during the swap to the new engine, in order, brief first', async () => {
    const bench = await Bench.start()
    const { id } = await bench.working()
    let open = (): void => {}
    bench.codex.onOpen = () => new Promise((resolve) => (open = resolve))
    const swap = bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await until(() => bench.codex.sessions.length === 1)
    await bench.order(id, 'one')
    await bench.order(id, 'two')
    expect(await bench.fails({ type: 'unit.swap', unitId: id, engine: 'codex' })).toMatch(/already changing/)
    expect(await bench.fails({ type: 'unit.interrupt', unitId: id })).toMatch(/changing engines/)
    open()
    await swap
    await until(() => bench.codex.last.sent.length === 2)
    expect(bench.codex.last.texts[0]).toMatch(/^# Handoff[\s\S]*\none$/)
    expect(bench.codex.last.texts[0]).not.toContain('- one')
    expect(bench.codex.last.texts[1]).toBe('two')
  })

  it('gives them to the old engine when the swap fails', async () => {
    const bench = await Bench.start()
    const { id } = await bench.working()
    bench.codex.onOpen = async () => { await pause(30); throw new Error('no') }
    const swap = bench.fails({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await until(() => bench.codex.sessions.length === 1)
    await bench.order(id, 'one')
    await swap
    await until(() => bench.claude.last.sent.length === 1 && bench.claude.sessions.length === 2)
    expect(bench.claude.last.texts).toEqual(['one'])
  })

  it('works on a unit that could not start, and passes its orders on', async () => {
    const bench = await Bench.start()
    bench.claude.onOpen = () => Promise.reject(new Error('signed out'))
    const id = await bench.spawn({ order: 'Do this' })
    await until(() => bench.loops()[0])
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await until(() => bench.codex.last.sent.length === 1)
    expect(bench.codex.last.texts[0]).toMatch(/Do this$/)
    expect(bench.loops()).toEqual([])
    expect(bench.unit(id).queue).toEqual([])
  })

  it('works although the old engine neither stops nor closes', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.onInterrupt = () => new Promise(() => {})
    session.onClose = () => new Promise(() => {})
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    expect(bench.unit(id)).toMatchObject({ engine: 'codex', status: 'idle' })
  })

  it('does not outlive the unit', async () => {
    const bench = await Bench.start()
    const { id } = await bench.working()
    let open = (): void => {}
    bench.codex.onOpen = () => new Promise((resolve) => (open = resolve))
    const swap = bench.fails({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await until(() => bench.codex.sessions.length === 1)
    await bench.do({ type: 'unit.disband', unitId: id })
    open()
    await swap
    await until(() => bench.codex.last.closed)
    expect(bench.realm.snapshot().units).toEqual([])
  })

  it('tells everything to an engine that began a new conversation instead of resuming the old one', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Early wish')
    session.finish('Done.')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await bench.order(id, 'Later wish')
    await until(() => bench.codex.last.running)
    bench.codex.last.finish('ok')
    bench.claude.onOpen = (s) => { s.sessionId = 'blank' }
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'claude' })
    await bench.order(id, 'Go')
    await until(() => bench.claude.last.sent.length === 1)
    expect(bench.claude.last.options.resume).toBe(session.sessionId)
    expect(bench.claude.last.texts[0]).toContain('You do not have its conversation')
    expect(bench.claude.last.texts[0]).toContain('Early wish')
    expect(bench.unit(id).tenures.at(-1)).toMatchObject({ sessionId: 'blank' })
  })

  it('does so without a swap, too', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Early wish')
    session.finish('Done.')
    session.emit({ type: 'closed' })
    bench.claude.onOpen = (s) => { s.sessionId = 'blank' }
    await bench.order(id, 'Go')
    await until(() => bench.claude.sessions.length === 2 && bench.claude.last.sent.length === 1)
    const [text] = bench.claude.last.texts
    expect(text).toMatch(/^# Handoff[\s\S]*Early wish[\s\S]*\nGo$/)
    expect(text).not.toContain('- Go')
    expect((await bench.transcript(id)).at(-1)).toMatchObject({ type: 'handoff', from: 'claude', to: 'claude' })
    await bench.order(id, 'More')
    await until(() => bench.claude.last.sent.length === 2)
    expect(bench.claude.last.texts[1]).toBe('More')
  })

  it('starts the same engine over in a new session', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working('Wish')
    session.finish('ok')
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'claude' })
    expect(bench.claude.last.options.resume).toBeUndefined()
    await bench.order(id, 'x')
    await until(() => bench.claude.last.sent.length === 1)
    expect(bench.claude.last.texts[0]).toContain('Wish')
  })

  it('keeps items apart when engines reuse ids, and what earlier engines wrote when one resets', async () => {
    const bench = await Bench.start()
    const { id, session } = await bench.working()
    session.say('from claude', 'item_1')
    session.end()
    await bench.do({ type: 'unit.swap', unitId: id, engine: 'codex' })
    await bench.order(id, 'x')
    const codex = bench.codex.last
    await until(() => codex.running)
    codex.say('from ', 'item_1')
    codex.emit({ type: 'transcript', op: { op: 'append', itemId: 'item_1', field: 'text', text: 'codex' } })
    const texts = async (): Promise<string[]> => (await bench.transcript(id)).flatMap((i) => (i.type === 'assistant' ? [i.text] : []))
    expect(await texts()).toEqual(['from claude', 'from codex'])
    codex.emit({ type: 'transcript', op: { op: 'reset', items: [{ id: 'n', at: 0, type: 'assistant', text: 'rewritten' }] } })
    expect(await texts()).toEqual(['from claude', 'rewritten'])
  })
})

it('a crash in the middle of a swap brings the unit back on its old engine', async () => {
  const bench = await Bench.start()
  const { id, session } = await bench.working()
  bench.codex.onOpen = () => new Promise(() => {})
  void bench.realm.execute({ type: 'unit.swap', unitId: id, engine: 'codex' })
  await until(() => bench.codex.sessions.length === 1)
  const after = await bench.crash()
  expect(after.unit(id)).toMatchObject({ engine: 'claude', status: 'dormant' })
  await after.order(id, 'go on')
  await until(() => after.claude.sessions[0]?.sent.length === 1)
  expect(after.claude.last.options.resume).toBe(session.sessionId)
})

describe('git in the realm', () => {
  const changes = (bench: Bench) => bench.realm.snapshot().loops.filter((loop) => loop.kind === 'changes')

  it('a turn that leaves changes opens one housekeeping loop per directory; committing closes it', async () => {
    const repo = temporaryRepo()
    const bench = await Bench.start(repo)
    const { id, session } = await bench.working()
    const other = await bench.working('y', { name: 'Curie' })
    write(repo, { 'new.txt': 'a\nb\n' })
    session.finish('Done.')
    await pause(150)
    expect(changes(bench)).toEqual([])
    other.session.finish('Done.')
    const loop = await until(() => changes(bench)[0])
    expect(loop).toMatchObject({ weight: 'housekeeping', title: expect.stringMatching(/^Uncommitted changes in /), detail: '1 file changed on main (+2 −0): new.txt.' })
    expect(loop).not.toHaveProperty('unitId')
    expect(bench.realm.snapshot().cities[0]).toMatchObject({ git: { changedFiles: 1 }, trackedFiles: 1 })
    expect(await bench.realm.query('diff', { cityId: bench.cityId })).toMatchObject({ files: [{ path: 'new.txt' }], state: expect.stringMatching(/^[0-9a-f]{40}$/) })
    for (const l of bench.loops()) await bench.do({ type: 'loop.close', loopId: l.id })
    await bench.do({ type: 'turn.end' })
    expect(changes(bench)).toHaveLength(1)

    await bench.do({ type: 'city.commit', cityId: bench.cityId, unitId: id, message: 'Add new' })
    expect(changes(bench)).toEqual([])
    expect((await bench.closedLoops()).at(-1)!.resolution).toEqual({ how: 'committed', by: 'you', note: 'Add new' })
    expect(git(repo, 'log', '-1', '--format=%s').trim()).toBe('Add new')
  })

  it('commits what was shown and nothing that came after', async () => {
    const repo = temporaryRepo()
    const bench = await Bench.start(repo)
    const { id, session } = await bench.working()
    write(repo, { 'a.txt': 'one\n', 'readme.md': 'HELLO\n' })
    session.finish('Done.')
    const look = () => bench.realm.query('diff', { cityId: bench.cityId })
    const commit = { type: 'city.commit', cityId: bench.cityId, message: 'Seen' } as const
    const { state } = await look()
    write(repo, { 'readme.md': 'howdy\n' })
    expect(await bench.fails({ ...commit, state })).toBe('The changes have moved on since you looked. Check them again.')
    const again = await look()
    await bench.order(id, 'now rewrite auth')
    await until(() => session.running)
    expect(await bench.fails(commit)).toMatch(/^Ada is still working there/)
    await bench.do({ ...commit, state: again.state })
    expect(git(repo, 'status', '--porcelain')).toBe('')
    session.emit({ type: 'escort', escort: { id: 'e', name: 'Scout', task: 't', status: 'working', startedAt: 0 } })
    session.finish('Scout goes on.')
    write(repo, { 'b.txt': 'half' })
    expect(await bench.fails(commit)).toMatch(/^Ada is still working there/)
  })

  it('closes when someone else commits, and stays away once dismissed until something changes', async () => {
    const repo = temporaryRepo()
    const bench = await Bench.start(repo)
    const { id, session } = await bench.working()
    write(repo, { 'new.txt': 'a' })
    session.finish('Done.')
    await until(() => changes(bench)[0])
    await bench.do({ type: 'loop.close', loopId: changes(bench)[0]!.id })
    const again = async (): Promise<void> => {
      await bench.order(id, 'x')
      await until(() => session.running)
      session.finish('Done.')
      await pause(200)
    }
    await again()
    expect(changes(bench)).toEqual([])
    write(repo, { 'new.txt': 'ab' })
    await again()
    expect(changes(bench)).toHaveLength(1)
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', 'by hand')
    await bench.do({ type: 'city.refresh', cityId: bench.cityId })
    expect(changes(bench)).toEqual([])
    expect((await bench.closedLoops()).at(-1)!.resolution).toMatchObject({ how: 'committed', by: 'agent' })
  })

  it('does not blame agents for changes in a city they never worked in', async () => {
    const repo = temporaryRepo()
    write(repo, { 'mine.txt': 'x' })
    const bench = await Bench.start(repo)
    await bench.do({ type: 'city.refresh', cityId: bench.cityId })
    expect(changes(bench)).toEqual([])
    expect(bench.realm.snapshot().cities[0]!.git!.changedFiles).toBe(1)
  })

  it('gives a unit its own worktree, with its own loop, and keeps it while it holds work', async () => {
    const bench = await Bench.start(temporaryRepo())
    const { id, session } = await bench.working('x', { worktree: true })
    const { worktree, cwd } = bench.unit(id)
    expect(worktree!.branch).toMatch(/^hexarch\/ada-[0-9a-f]{6}$/)
    expect(cwd.startsWith(`${bench.dataDir}/worktrees/`)).toBe(true)
    expect(session.options.cwd).toBe(cwd)
    write(cwd, { 'w.txt': 'x' })
    session.finish('Done.')
    expect(await until(() => changes(bench)[0])).toMatchObject({ unitId: id, title: 'Ada left uncommitted changes in its worktree' })
    expect(bench.realm.snapshot().cities[0]!.git!.changedFiles).toBe(0)
    expect(await bench.realm.query('files', { cityId: bench.cityId, unitId: id, query: 'w.t' })).toEqual(['w.txt'])
    await bench.do({ type: 'unit.disband', unitId: id })
    expect(bench.toasts().at(-1)).toBe(`The worktree of Ada is kept because it has uncommitted changes: ${worktree!.path}`)
    expect(changes(bench)).toEqual([])

    const clean = await bench.spawn({ name: 'Curie', worktree: true })
    const path = bench.unit(clean).worktree!.path
    await bench.do({ type: 'unit.disband', unitId: clean })
    expect(git(bench.path, 'worktree', 'list')).not.toContain(path)
  })

  it('refuses a worktree outside git and leaves no trace', async () => {
    const bench = await Bench.start()
    expect(await bench.fails({ type: 'unit.spawn', cityId: bench.cityId, name: 'Ada', worktree: true })).toMatch(/needs a git repository/)
    await bench.spawn({ name: 'Ada' })
    expect(await bench.fails({ type: 'city.commit', cityId: bench.cityId, message: 'x' })).toMatch(/not a git repository/)
  })
})
