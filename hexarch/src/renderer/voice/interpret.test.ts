import type { RealmCommand } from '@shared/commands'
import { realmCommandSchema } from '@shared/commands'
import type { RealmSnapshot } from '@shared/types'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { interpret, vocabulary } from './interpret'
import { asking, city, loop, permission, plan, question, realm, unit } from './testing'
import type { Intent } from './types'

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000) })
afterEach(() => void vi.useRealTimers())

interface Setup { snapshot?: RealmSnapshot; selected?: string; focused?: string }

const ask = (text: string, { snapshot = realm(), selected, focused }: Setup = {}): Intent => {
  const intent = interpret(text, { snapshot, selectedUnitId: selected, focusedLoopId: focused })
  if (intent.type === 'commands') for (const command of intent.commands) realmCommandSchema.parse(command)
  return intent
}

/** Compact forms, so a table of utterances stays readable. */
function brief(command: RealmCommand): string {
  switch (command.type) {
    case 'unit.order': return `${command.unitId}${command.whenBusy === 'queue' ? ' later' : ''}: ${command.text}`
    case 'unit.interrupt': return `stop ${command.unitId}`
    case 'unit.respond': return `respond ${command.unitId}/${command.requestId} ${JSON.stringify(command.response)}`
    case 'unit.swap': return `swap ${command.unitId} ${command.engine}${command.config ? ` ${JSON.stringify(command.config)}` : ''}${command.carryOn ? ' go' : ''}`
    case 'unit.configure': return `configure ${command.unitId} ${JSON.stringify(command.patch)}`
    case 'unit.spawn': {
      const { type: _, via: __, cityId, engine, order, ...rest } = command
      return `spawn ${engine ?? 'default'} in ${cityId}${Object.keys(rest).length ? ` ${JSON.stringify(rest)}` : ''}${order ? `: ${order}` : ''}`
    }
    case 'backlog.add': return `backlog ${command.cityId}: ${command.text}`
    case 'city.commit': return `commit ${command.cityId}${command.unitId ? `/${command.unitId}` : ''}: ${command.message}`
    case 'loop.snooze': return `snooze ${command.loopId} ${'until' in command.snooze ? `${(command.snooze.until - Date.now()) / 60_000}m` : `turn ${command.snooze.untilTurn}`}`
    case 'loop.close': return `close ${command.loopId}`
    case 'turn.end': return command.force ? 'end turn anyway' : 'end turn'
    default: return JSON.stringify(command)
  }
}

function read(text: string, setup?: Setup): string {
  const intent = ask(text, setup)
  if (intent.type === 'commands') return intent.commands.map(brief).join(' | ')
  if (intent.type === 'ui') return `ui ${Object.values(intent.action).join(' ')}`
  return intent.type
}

const table = (rows: [heard: string, meaning: string][], setup?: Setup) =>
  test.each(rows)('%s → %s', (heard, meaning) => expect(read(heard, setup)).toBe(meaning))

describe('talking to a unit', () => {
  table([
    ['Ada, run the tests.', 'ada: run the tests.'],
    ['Ada run the tests', 'ada: run the tests'],
    ['Ada: run the tests', 'ada: run the tests'],
    ['Hey Ada, run the tests', 'ada: run the tests'],
    ['Okay, Ada, run the tests', 'ada: run the tests'],
    ['tell Ada to run the tests', 'ada: run the tests'],
    ['Please tell Ada to run the tests.', 'ada: run the tests.'],
    ['Can you ask Ada to run the tests?', 'ada: run the tests?'],
    ['ask Kepler why the build is failing', 'kepler: why the build is failing'],
    ['Ask Kepler if the build passes', 'kepler: Tell me if the build passes'],
    ['tell Ada not to touch the config', 'ada: Do not touch the config'],
    ['have Ada run the tests', 'ada: run the tests'],
    ['get Ada to run the tests', 'ada: run the tests'],
    ['I want Kepler to look at the logs', 'kepler: look at the logs'],
    ['Run the tests, Ada.', 'ada: Run the tests'],
    ['Ada, fix useAuth() in src/hooks/useAuth.ts — then run `npm test`', 'ada: fix useAuth() in src/hooks/useAuth.ts — then run `npm test`'],
    ['Ada, 1. fix it\n2. test it', 'ada: 1. fix it\n2. test it'],
    ['Ada, tell me what changed', 'ada: tell me what changed'],
    ['Ada, stop using lodash', 'ada: stop using lodash'],
    ['Ada, use the staging database', 'ada: use the staging database'],
    ['Ada, plan the migration', 'ada: plan the migration'],
    ['Ada, edit the readme', 'ada: edit the readme'],
    ['Ada, approve the pull request from Sam', 'ada: approve the pull request from Sam'],
    ['Ada, commit and push', 'ada: commit and push'],
    ['Ada, commit the parser fix separately', 'ada: commit the parser fix separately'],
    ['Ada', 'ui select-unit ada'],
  ])

  test('says what will happen', () => {
    expect(ask('Ada, run the tests').say).toBe('Tell Ada: run the tests')
    expect(ask("Ada, when you're done, run the tests").say).toBe('When Ada is done: run the tests')
  })
})

describe('names as speech recognition writes them', () => {
  table([
    ['Ida, run the tests', 'ada: run the tests'],
    ['Aida run the tests', 'ada: run the tests'],
    ['Eda, run the tests.', 'ada: run the tests.'],
    ['Capler, run the tests', 'kepler: run the tests'],
    ['Keppler run the tests', 'kepler: run the tests'],
    ['Touring, run the tests', 'turing: run the tests'],
    ['Oiler, run the tests', 'euler: run the tests'],
    ['Tell oiler to run the tests', 'euler: run the tests'],
    ['Curry, run the tests', 'curie: run the tests'],
    ['Dyke Straw, run the tests', 'dijkstra: run the tests'],
    ['Interrupt Dake Straw.', 'answer'],
    ['tell Dikestra to run the tests', 'dijkstra: run the tests'],
    ['Ask no there why the build is failing.', 'noether: why the build is failing.'],
    ['Ado and Kepler stop.', 'stop ada | stop kepler'],
    // Rather ask than reach the wrong unit.
    ['Adel and Kepler stop.', 'unclear'],
    ['tell Bartholomew to run the tests', 'unclear'],
  ])

  test('names a near miss', () => expect(ask('Adel, run the tests', { selected: 'kepler' })).toMatchObject({ type: 'unclear', say: 'I heard "Adel". Did you mean Ada?' }))

  test('does not choose between names that sound alike', () => {
    const snapshot = realm({ units: [unit('Marie'), unit('Mary')] })
    expect(ask('Mari, run the tests', { snapshot })).toMatchObject({ type: 'unclear', say: '"Mari" could be Marie or Mary. Say which one.' })
    expect(read('Mary, run the tests', { snapshot })).toBe('mary: run the tests')
  })

  test('numbered names', () => {
    const snapshot = realm({ units: [unit('Ada'), unit('Ada 2'), unit('Ada 3')] })
    expect(read('Ada two, run the tests', { snapshot })).toBe('ada 2: run the tests')
    expect(read('Ada 3 run the tests', { snapshot })).toBe('ada 3: run the tests')
    expect(read('Ada, run the tests', { snapshot })).toBe('ada: run the tests')
  })

  describe('ordinary words are not names', () => {
    table([
      ['Add a test for the header', 'kepler: Add a test for the header'],
      ['During startup, log the version', 'kepler: During startup, log the version'],
      ['Query the users table', 'kepler: Query the users table'],
      ['No, there is another way', 'kepler: No, there is another way'],
      ['Data loading is slow, look into it', 'kepler: Data loading is slow, look into it'],
      ['Audit the dependencies', 'kepler: Audit the dependencies'],
      ['It should also handle errors', 'kepler: It should also handle errors'],
      ["Ada's tests are failing, take a look", "kepler: Ada's tests are failing, take a look"],
      ['Ada is stuck, take over her work', 'kepler: Ada is stuck, take over her work'],
    ], { selected: 'kepler' })
  })
})

describe('several units', () => {
  table([
    ['everyone in api-server, pull main', 'kepler: pull main | turing: pull main | noether: pull main'],
    ['Everyone in API server, pull main.', 'kepler: pull main. | turing: pull main. | noether: pull main.'],
    ['Everyone in API-server. Pull main.', 'kepler: Pull main. | turing: Pull main. | noether: Pull main.'],
    ['tell everyone in the API server to pull main', 'kepler: pull main | turing: pull main | noether: pull main'],
    ['all agents in web, pull main', 'ada: pull main | euler: pull main | dijkstra: pull main'],
    ['everybody in the sample app, pull main', 'curie: pull main'],
    ['Ada and Kepler, stop', 'stop ada | stop kepler'],
    ['Ada, Kepler and Euler, pull main', 'ada: pull main | kepler: pull main | euler: pull main'],
    ['tell Ada and Kepler to pull main', 'ada: pull main | kepler: pull main'],
    ['everyone stop', 'stop ada | stop kepler'],
    ['everyone in mobile, pull main', 'unclear'],
    ['tell the agents in web to pull main', 'ada: pull main | euler: pull main | dijkstra: pull main'],
    ['Ada and Bob, run the tests', 'unclear'],
    ['Ada, Kepler broke the build', 'ada: Kepler broke the build'],
  ])
})

describe('walking the loops', () => {
  const snapshot = realm({ loops: [loop('report', 'ada')] })
  table([
    ['next', 'ui next-loop'],
    ['Next.', 'ui next-loop'],
    ['skip this one', 'ui next-loop'],
    ['back', 'ui previous-loop'],
    ['go back', 'ui previous-loop'],
    ['what needs me', 'ui next-loop'],
    ['What needs me?', 'ui next-loop'],
    ['who needs me', 'ui next-loop'],
    ['brief me', 'answer'],
    ['go back to the old layout', 'unclear'],
    ['next steps for the parser', 'unclear'],
  ], { snapshot })

  test('nothing left', () => expect(ask('what needs me')).toEqual({ type: 'answer', say: 'Nothing needs you.' }))
  test('stays on the focused loop when asked what is waiting', () =>
    expect(ask('what needs me', { snapshot, focused: 'report-ada' })).toMatchObject({ type: 'answer', say: '1 thing needs you. Ada has a report: report of ada.' }))
})

describe('approving', () => {
  const YES = 'respond ada/p1 {"optionId":"once"}'
  const setup = { snapshot: asking(permission()), focused: 'asked', selected: 'kepler' }

  describe('means it', () => {
    table(([
      'approve', 'Approve.', 'Approved.', 'Aprove.', 'a prove', 'allow', 'allow it', 'yes', 'Yes.', 'yeah', 'yep', 'yes, go ahead', 'Yes, please.', 'go ahead', 'do it',
      'ok, go ahead', 'sure, go ahead', 'yes approve that', 'approve the command', 'allow it just this once', 'Yes, you can run it.',
      'Ada, approve', 'Ada, yes', 'tell Ada yes', 'tell Ada to go ahead', 'Ada, go ahead', 'Ida, approved.', 'approve, Ada', 'approve Ada', "approve Ada's request", 'Yes, do that.',
    ]).map((heard) => [heard, YES] as [string, string]), setup)
  })

  describe('is not an approval', () => {
    table(([
      ['Approve the login copy with marketing', 'kepler: Approve the login copy with marketing'],
      ['Allow users to reset their password', 'kepler: Allow users to reset their password'],
      ['Accept invitations by email', 'kepler: Accept invitations by email'],
      ['Yesterday it worked', 'kepler: Yesterday it worked'],
      ['Go ahead and refactor the parser', 'kepler: Go ahead and refactor the parser'],
      ['Improve the error message', 'kepler: Improve the error message'],
      ['Do it with a worker instead', 'kepler: Do it with a worker instead'],
      ['Always allow', 'unclear'],
      ['Yes, always allow that', 'unclear'],
      ['Allow all of them', 'unclear'],
      ["yes and don't ask again", 'unclear'],
      ['Yes, but only on staging', 'unclear'],
      ['Yes, and also delete the branch', 'unclear'],
      ['yes no wait', 'unclear'],
      ['okay', 'unclear'],
      ['sure', 'unclear'],
      ['Improve.', 'unclear'],
      ['Aprize.', 'unclear'],
      ['A-pre-ve.', 'unclear'],
      ['Test.', 'unclear'],
      ['Kepler, approve', 'unclear'],
      ['Everyone, approve', 'unclear'],
      ['Ada, approve the pull request', 'ada: approve the pull request'],
      ['Approve, Kepler.', 'unclear'],
      ['Yes, Kepler', 'unclear'],
      ['I approve', 'unclear'],
      ['not approved', 'unclear'],
      ['No, wait, yes', 'unclear'],
      ['no go ahead', 'unclear'],
      ['yeah no', 'unclear'],
      ['yeah right', 'unclear'],
      ['yes, stop', 'unclear'],
      ['yes to all', 'unclear'],
      ['approve everything', 'unclear'],
      ['He said yes', 'kepler: He said yes'],
      ['I would approve this if it had tests', 'kepler: I would approve this if it had tests'],
      ['Allow everyone to comment', 'kepler: Allow everyone to comment'],
      ['full access', 'unclear'],
    ]), setup)
  })

  describe('nothing focused', () => {
    table([['yes', 'unclear'], ['approve', 'unclear'], ['no', 'unclear'], ['go ahead', 'unclear'], ['later', 'unclear'], ['done', 'unclear'], ['Ada, approve', YES]], { snapshot: asking(permission()), selected: 'kepler' })
  })

  test('a named unit with two requests is not guessed at', () =>
    expect(ask('Ada, approve', { snapshot: asking(permission('p1'), permission('p2')) })).toMatchObject({ type: 'unclear' }))
  test('two requests, one of them focused', () =>
    expect(read('approve', { snapshot: asking(permission('p1'), permission('p2')), focused: 'asked' })).toBe(YES))
  test('never a lasting grant, even when it is the only way to allow', () => {
    const request = permission() as Extract<ReturnType<typeof permission>, { kind: 'permission' }>
    const snapshot = asking({ ...request, options: request.options.filter((option) => option.id !== 'once') })
    expect(ask('approve', { snapshot, focused: 'asked' }).type).toBe('unclear')
  })
  test('a loop with nothing to approve', () =>
    expect(ask('approve', { snapshot: realm({ loops: [loop('report', 'ada')] }), focused: 'report-ada', selected: 'ada' }).type).toBe('unclear'))
  test('a loop that is gone', () => expect(ask('approve', { snapshot: realm(), focused: 'asked' }).type).toBe('unclear'))
  test('says what it allows', () => expect(ask('approve', setup).say).toBe('Allow Ada: Run npm test (allow once)'))
})

describe('denying', () => {
  const no = (message?: string) => `respond ada/p1 ${JSON.stringify({ optionId: 'no', message })}`
  table([
    ['no', no()], ['No.', no()], ['deny', no()], ['Deny it.', no()], ['nope', no()], ["don't", no()], ["don't allow that", no()], ['do not approve', no()], ['reject', no()],
    ['No, use the staging database instead.', no('use the staging database instead.')],
    ['No use the staging database instead', no('use the staging database instead')],
    ["No, don't. Use pnpm.", no('Use pnpm.')],
    ['deny because it touches production', no('it touches production')],
    ['Ada, no, use pnpm', no('use pnpm')],
    ['Deny access to admin pages for guests', 'kepler: Deny access to admin pages for guests'],
    ['Reject invalid emails in the form', 'kepler: Reject invalid emails in the form'],
    ["Don't log passwords anywhere", "kepler: Don't log passwords anywhere"],
    ['No tests are needed for this', 'kepler: No tests are needed for this'],
  ], { snapshot: asking(permission()), focused: 'asked', selected: 'kepler' })

  test('prefers a plain no over blocking for good', () => {
    const request = permission() as Extract<ReturnType<typeof permission>, { kind: 'permission' }>
    const snapshot = asking({ ...request, options: [{ id: 'block', label: 'Always block npmjs.org', role: 'deny' }, { id: 'stop', label: 'Deny and stop', role: 'deny' }, ...request.options] })
    expect(read('deny', { snapshot, focused: 'asked' })).toBe('respond ada/p1 {"optionId":"no"}')
  })
})

describe('plans', () => {
  table([
    ['approve', 'respond ada/plan1 {"optionId":"approve-ask"}'],
    ['approve, edit freely', 'respond ada/plan1 {"optionId":"approve-edits"}'],
    ['keep planning', 'respond ada/plan1 {"optionId":"keep"}'],
    ['no, keep the old API', 'respond ada/plan1 {"optionId":"keep","message":"keep the old API"}'],
  ], { snapshot: asking(plan()), focused: 'asked', selected: 'ada' })
})

describe('questions', () => {
  const answer = (value: unknown) => `respond ada/q ${JSON.stringify({ answers: { q1: value } })}`
  const setup = { snapshot: asking(question(['Postgres (Recommended)', 'SQLite', 'Use Redis for sessions'])), focused: 'asked', selected: 'ada' }
  table([
    ['Postgres', answer(['Postgres (Recommended)'])],
    ['postgres.', answer(['Postgres (Recommended)'])],
    ["Let's go with Postgres", answer(['Postgres (Recommended)'])],
    ['SQ lite', answer(['SQLite'])],
    ['redis', answer(['Use Redis for sessions'])],
    ['option two', answer(['SQLite'])], ['Option 2.', answer(['SQLite'])], ['option to', answer(['SQLite'])], ['number three', answer(['Use Redis for sessions'])],
    ['two', answer(['SQLite'])], ['the second one', answer(['SQLite'])], ['the last one', answer(['Use Redis for sessions'])], ['option b', answer(['SQLite'])],
    ['Ada, option one', answer(['Postgres (Recommended)'])],
    ['answer: MySQL, version 8', answer('MySQL, version 8')],
    ['Whatever the other service uses', answer('Whatever the other service uses')],
    ['neither', 'unclear'], ['option five', 'unclear'], ['yes', 'unclear'],
    ['Kepler, run the tests', 'kepler: run the tests'],
    ['later', 'snooze asked turn 8'],
    ['done', 'unclear'],
  ], setup)

  test('yes and no can be options', () => {
    const snapshot = asking(question(['Yes', 'No']))
    expect(read('Yes.', { snapshot, focused: 'asked' })).toBe(answer(['Yes']))
    expect(read('no', { snapshot, focused: 'asked' })).toBe(answer(['No']))
  })
  test('several answers', () => {
    const snapshot = asking(question(['Lint', 'Tests', 'Types'], { multiSelect: true }))
    expect(read('one and three', { snapshot, focused: 'asked' })).toBe(answer(['Lint', 'Types']))
    expect(read('lint and tests', { snapshot, focused: 'asked' })).toBe(answer(['Lint', 'Tests']))
  })
  test('secrets are not spoken', () => expect(read('answer hunter2', { snapshot: asking(question([], { secret: true })), focused: 'asked' })).toBe('unclear'))
})

describe('later and done', () => {
  const setup = { snapshot: realm({ loops: [loop('report', 'ada')] }), focused: 'report-ada', selected: 'ada' }
  table([
    ['later', 'snooze report-ada turn 8'], ['not now', 'snooze report-ada turn 8'], ['snooze', 'snooze report-ada turn 8'], ['next turn', 'snooze report-ada turn 8'], ['snooze until next turn', 'snooze report-ada turn 8'],
    ['Snooze 10 minutes.', 'snooze report-ada 10m'], ['snooze ten minutes', 'snooze report-ada 10m'], ['snooze it for twenty five minutes', 'snooze report-ada 25m'],
    ['remind me in half an hour', 'snooze report-ada 30m'], ['remind me in an hour', 'snooze report-ada 60m'], ['in two hours', 'snooze report-ada 120m'],
    ['done', 'close report-ada'], ['Got it.', 'close report-ada'], ['God it.', 'close report-ada'], ['okay, got it', 'close report-ada'], ['mark as read', 'close report-ada'],
    ['Later we should split this file', 'ada: Later we should split this file'],
    ['Done is a bad name for that state', 'ada: Done is a bad name for that state'],
    ['snooze Ada for ten minutes', 'snooze report-ada 10m'],
    ['Ada, later', 'snooze report-ada turn 8'],
  ], setup)

  test('answers a question asked in prose', () =>
    expect(read('yes please', { snapshot: realm({ loops: [loop('reply', 'ada')] }), focused: 'reply-ada', selected: 'kepler' })).toBe('ada: yes please'))
})

describe('ending the turn', () => {
  table([['end turn', 'end turn'], ['End the turn.', 'end turn'], ['And turn.', 'end turn'], ['next turn', 'end turn'], ['end turn anyway', 'end turn anyway'], ['And turn on the lights', 'unclear']])
  describe('with loops open', () => {
    table([['end turn', 'answer'], ['force end turn', 'answer'], ['end the turn now', 'answer'], ['end the turn anyway', 'end turn anyway']], { snapshot: asking(permission()) })
  })
})

describe('stopping', () => {
  table([
    ['stop', 'stop ada'], ['Stop!', 'stop ada'], ['stop Kepler', 'stop kepler'], ['interrupt Capler', 'stop kepler'], ['stop everyone', 'stop ada | stop kepler'], ['stop everything', 'stop ada | stop kepler'],
    ['stop Ada and Kepler', 'stop ada | stop kepler'], ['Ada, stop', 'stop ada'], ['tell Kepler to stop', 'stop kepler'], ['stop Euler', 'answer'],
    ['stop using lodash in the parser', 'ada: stop using lodash in the parser'],
    ['cancel', 'answer'], ['never mind', 'answer'],
  ], { selected: 'ada' })
  test('nobody meant', () => expect(read('stop')).toBe('unclear'))
})

describe('new units', () => {
  table([
    ['new Claude agent in web to fix the login bug', 'spawn claude in web: fix the login bug'],
    ['New Cloud agent in web to fix the login bug.', 'spawn claude in web: fix the login bug.'],
    ['send two Codex agents to api-server to write tests', 'spawn codex in api-server: write tests | spawn codex in api-server: write tests'],
    ['Send two codecs agents to API server to write unit tests.', 'spawn codex in api-server: write unit tests. | spawn codex in api-server: write unit tests.'],
    ['start a new agent in web', 'spawn default in web'],
    ['new Codex in the sample app: upgrade React', 'spawn codex in sample-nextjs-app: upgrade React'],
    ['Create an agent to fix the login bug in web', 'spawn default in web: fix the login bug in web'],
    ['spawn a Claude agent called Grace in web in its own worktree to fix the header', 'spawn claude in web {"name":"Grace","worktree":true}: fix the header'],
    ['new Claude agent in web in plan mode to look at routing', 'spawn claude in web {"config":{"stance":"plan"}}: look at routing'],
    ['new agent', 'ui open new-unit'],
    ['new Claude agent to fix the login bug', 'unclear'],
    ['new Claude agent in mobile to fix the login bug', 'unclear'],
    ['send forty agents to web', 'unclear'],
    ['create two agents in web and api-server', 'unclear'],
    ['start Codex in web', 'spawn codex in web'],
  ])
  describe('orders that sound like it', () => {
    table([
      ['Add a unit test for the parser', 'ada: Add a unit test for the parser'],
      ['Create a new agent class in the parser', 'ada: Create a new agent class in the parser'],
      ['Add an agent to the web sidebar', 'ada: Add an agent to the web sidebar'],
      ['Start Claude in the CI pipeline', 'ada: Start Claude in the CI pipeline'],
      ['Start a Claude SDK example', 'ada: Start a Claude SDK example'],
      ['Send an email to the team', 'ada: Send an email to the team'],
    ], { selected: 'ada' })
  })
  test('uses the selected unit\'s city', () => expect(read('new Claude agent to fix the login bug', { selected: 'kepler' })).toBe('spawn claude in api-server: fix the login bug'))
  test('an engine that is missing', () => {
    const snapshot = realm({ engines: [{ id: 'codex', name: 'Codex', installed: false, signedIn: false, problem: 'It is not installed.' }] })
    expect(ask('new Codex agent in web', { snapshot })).toMatchObject({ type: 'unclear', say: 'Codex is not available here. It is not installed.' })
  })
})

describe('engines, stances, models and effort', () => {
  table([
    ['switch Ada to Codex and carry on', 'swap ada codex go'],
    ['Switch Ada to Codex and Carryon.', 'swap ada codex go'],
    ['Switch Aida to codecs and carry on.', 'swap ada codex go'],
    ['switch Ada to Codex', 'swap ada codex'],
    ['Ada, switch to Codex and keep going', 'swap ada codex go'],
    ['switch Ada to Codex and fix the build', 'swap ada codex | ada: fix the build'],
    ['switch Turing to Claude opus', 'swap turing claude {"model":"opus"}'],
    ['switch Ada to Claude', 'answer'],
    ['switch to Codex', 'swap euler codex'],
    ['set Ada to plan mode', 'configure ada {"stance":"plan"}'],
    ['Set Curry to plan mode.', 'configure curie {"stance":"plan"}'],
    ['put Ada in auto mode', 'configure ada {"stance":"auto"}'],
    ['Ada, plan mode', 'configure ada {"stance":"plan"}'],
    ['Ada, go into plan mode.', 'configure ada {"stance":"plan"}'],
    ['plan mode', 'configure euler {"stance":"plan"}'],
    ['everyone in web, switch to plan mode', 'configure ada {"stance":"plan"} | configure euler {"stance":"plan"} | configure dijkstra {"stance":"plan"}'],
    ['give Ada full access', 'configure ada {"stance":"full"}'],
    ['set Ada to opus', 'configure ada {"model":"opus"}'],
    ['use sonnet for Ada', 'configure ada {"model":"sonnet"}'],
    ["change Ada's model to haiku", 'configure ada {"model":"haiku"}'],
    ['Turing, use GPT 5.2 codex', 'configure turing {"model":"gpt-5.2-codex"}'],
    ['set Ada to high effort', 'configure ada {"effort":"high"}'],
    ["set Ada's effort to extra high", 'configure ada {"effort":"xhigh"}'],
    ['Ada, use opus with high effort', 'configure ada {"model":"opus","effort":"high"}'],
    ['switch Turing to opus', 'unclear'],
    ['switch the parser to codex format', 'euler: switch the parser to codex format'],
    ['use the codex SDK for this', 'euler: use the codex SDK for this'],
    ['make the plan shorter', 'euler: make the plan shorter'],
    ['change the model to include an email field', 'euler: change the model to include an email field'],
  ], { selected: 'euler' })

  test.each(['let Ada do everything', 'Ada, bypass permissions', 'Ada, never ask me again', 'give Ada access', 'put Ada in full mode', 'set Ada to full'])('%s does not grant full access', (heard) =>
    expect(JSON.stringify(ask(heard))).not.toContain('"stance"'))
})

describe('queueing', () => {
  table([
    ["Turing, when you're done, update the changelog", 'turing later: update the changelog'],
    ["Turing, when you're done, update the change log.", 'turing later: update the change log.'],
    ["When you're done, update the changelog", 'ada later: update the changelog'],
    ["Ada, update the changelog when you're done", 'ada later: update the changelog'],
    ['Ada, after that, update the changelog', 'ada later: update the changelog'],
    ["tell Ada to update the changelog when she's done", 'ada later: update the changelog'],
    ['Ada, then run the linter', 'ada later: run the linter'],
    ['queue: run the linter', 'ada later: run the linter'],
    ['Ada, when the tests pass, open a pull request', 'ada: when the tests pass, open a pull request'],
    ["Ada, tell me when you're done with the parser", "ada: tell me when you're done with the parser"],
  ], { selected: 'ada' })
})

describe('backlog', () => {
  table([
    ['add to the web backlog: dark mode for settings', 'backlog web: dark mode for settings'],
    ['Add to the web backlog, dark mode for the settings page.', 'backlog web: dark mode for the settings page.'],
    ['add to the API server back log: rate limits', 'backlog api-server: rate limits'],
    ['add dark mode to the web backlog', 'backlog web: dark mode'],
    ['put rate limits on the backlog for api-server', 'backlog api-server: rate limits'],
    ['web backlog: dark mode', 'backlog web: dark mode'],
    ['add to the backlog: dark mode', 'backlog api-server: dark mode'],
    ['Fix the backlog page layout', 'kepler: Fix the backlog page layout'],
  ], { selected: 'kepler' })
  test('needs a city', () => expect(read('add to the backlog: dark mode')).toBe('unclear'))
})

describe('commit', () => {
  table([
    ['commit', 'commit web/ada: Fix the header'],
    ['commit web', 'commit web: Work from turn 7'],
    ['commit everything in api-server with the message fix flaky test', 'commit api-server: fix flaky test'],
    ['Ada, commit with the message fix the header', 'commit web/ada: fix the header'],
    ['Euler, commit with a message fix flaky test.', 'commit web/euler: fix flaky test.'],
    ['commit the parser first, then the tests', 'ada: commit the parser first, then the tests'],
  ], { selected: 'ada' })
  test('nothing to commit', () => {
    const snapshot = realm({ cities: [city('web', { git: { branch: 'main', ahead: 0, behind: 0, changedFiles: 0, insertions: 0, deletions: 0 } })] })
    expect(ask('commit web', { snapshot })).toEqual({ type: 'answer', say: 'Nothing to commit in web.' })
  })
})

describe('questions about the realm', () => {
  test.each([
    ['what is Ada doing', 'Ada is working on "Fix the header". Running npm test.'],
    ["What's Ada up to?", 'Ada is working on "Fix the header". Running npm test.'],
    ['Ada, what are you working on?', 'Ada is working on "Fix the header". Running npm test.'],
    ['ask Ada what she is doing', 'Ada is working on "Fix the header". Running npm test.'],
    ["Ada's status", 'Ada is working on "Fix the header". Running npm test.'],
    ['how is the web project going', 'web: Ada is working, Euler is idle and Dijkstra is idle. 3 changed files on main.'],
    ["how's Euler doing", 'Euler is idle.'],
    ['how many are working', '2 units of 7 are working: Ada and Kepler.'],
    ['How many agents are working right now?', '2 units of 7 are working: Ada and Kepler.'],
    ['who is idle', '5 units of 7 are idle: Turing, Euler, Curie, Dijkstra and Noether.'],
    ['how much have we spent', '$12.35 and 1.3 million tokens so far, $1.50 of it this turn.'],
    ['How much have we spent so far?', '$12.35 and 1.3 million tokens so far, $1.50 of it this turn.'],
    ['what turn is it', 'Turn 7.'],
    ["what's happening in web", 'web: Ada is working, Euler is idle and Dijkstra is idle. 3 changed files on main.'],
    ["what's in the web backlog", 'The web backlog is empty.'],
    ['how many agents do we have', '7 units in 3 cities.'],
  ])('%s', (heard, say) => expect(ask(heard)).toEqual({ type: 'answer', say }))

  table([
    ['how many tests are failing', 'ada: how many tests are failing'],
    ['what is the login page doing on submit', 'ada: what is the login page doing on submit'],
    ['who wrote the parser', 'ada: who wrote the parser'],
    ['what does this function do', 'ada: what does this function do'],
  ], { selected: 'ada' })
})

describe('getting around', () => {
  table([
    ['select Ada', 'ui select-unit ada'], ['go to Kepler', 'ui select-unit kepler'], ['show me Turing', 'ui select-unit turing'], ['where is Oiler', 'ui select-unit euler'],
    ['go to web', 'ui select-city web'], ['open the API server', 'ui select-city api-server'], ['show me the sample app', 'ui select-city sample-nextjs-app'],
    ['open the ledger', 'ui open ledger'], ['show the overview', 'ui open overview'], ['open settings', 'ui open settings'], ['show me the diff', 'ui open diff'], ['open terminal', 'ui open terminal'],
    ['close the panel', 'ui close-panel'], ["show Euler's changes", 'ui open diff'], ["show Ada's diff", 'ui select-unit ada'],
    ['new city', 'ui open found-city'],
    ['show me the login page', 'euler: show me the login page'], ['open the file parser.ts', 'euler: open the file parser.ts'],
    ['open a pull request', 'euler: open a pull request'],
  ], { selected: 'euler' })
})

describe('everything else', () => {
  test('goes to the selected unit word for word', () =>
    expect(read('  Fix the login bug, please — see issue #12.', { selected: 'ada' })).toBe('ada: Fix the login bug, please — see issue #12.'))
  test('an order may begin with a yes', () => expect(read('Sure, run the linter', { selected: 'ada' })).toBe('ada: Sure, run the linter'))
  test('is unclear without one', () =>
    expect(ask('Fix the login bug')).toEqual({ type: 'unclear', heard: 'Fix the login bug', say: 'No unit is selected. Start with a name, for example "Ada, run the tests".' }))
  test('nothing at all', () => expect(ask(' … ').type).toBe('unclear'))
  test('an empty realm', () => {
    const snapshot = realm({ units: [], cities: [] })
    for (const heard of ['next', 'stop', 'everyone stop', 'commit', 'approve', 'new agent to fix it', 'Ada, hi', 'brief me']) expect(() => ask(heard, { snapshot })).not.toThrow()
  })
  test('only offers names it knows to the speech model, selected first', () =>
    expect(vocabulary({ snapshot: realm(), selectedUnitId: 'euler' }).slice(0, 2)).toEqual(['Euler', 'Ada']))
})

test('an order is read back with one full stop', () =>
  expect(ask('Switch Ada to Codex and fix the refund bug.')).toMatchObject({ say: 'Switch Ada from Claude to Codex. Then: fix the refund bug.' }))

describe('the README examples', () => {
  table([
    ['Ada, run the tests', 'ada: run the tests'],
    ['Send a new agent to web to fix the login bug', 'spawn default in web: fix the login bug'],
    ['Switch Ada to Codex and carry on', 'swap ada codex go'],
    ['What needs me?', 'answer'],
    ['End turn', 'end turn'],
  ])
  table([
    ['Approve', 'respond ada/p1 {"optionId":"once"}'],
    ['No, use the existing helper', 'respond ada/p1 {"optionId":"no","message":"use the existing helper"}'],
    ['Later', 'snooze asked turn 8'],
  ], { snapshot: asking(permission()), focused: 'asked' })
})
