import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { structuredPatch } from 'diff'
import type { FileDiff } from '@shared/types'
import type { Job } from './jobs'
import { Crash, TurnFailure, type Permission, type ToolCall, type Turn } from './turn'

export interface Assignment {
  job: Job
  /** Whether edits are written to disk. Only ever true inside the demo's own directory. */
  writable: boolean
}

type Scenario = (turn: Turn, assignment: Assignment) => Promise<void>

const read = (path: string, escortId?: string): ToolCall => ({ name: 'Read', kind: 'read', title: path, input: { file_path: path }, escortId })
const search = (query: string, output: string, escortId?: string): ToolCall => ({ name: 'Grep', kind: 'search', title: query, input: { pattern: query }, output, escortId })
const run = (command: string, output: string, extra: Partial<ToolCall> = {}): ToolCall => ({ name: 'Bash', kind: 'command', title: command, input: { command }, output, exitCode: 0, ...extra })

const mayRun = (call: ToolCall, reason?: string): Permission => ({ key: call.title.split(' ')[0]!, call, reason, freeIn: ['auto', 'full'] })

/* ---------------------------------------------------------- building blocks */

async function investigate(turn: Turn, job: Job): Promise<void> {
  await turn.say(`I'll look at \`${job.read}\` first, and at what depends on it.`)
  await turn.tool(read(job.read))
  await turn.tool(search(job.search.query, job.search.hits))
  await turn.think(job.thought)
}

/** Returns false when the user refused. */
async function applyEdit(turn: Turn, { job, writable }: Assignment): Promise<boolean> {
  const { file, find, replace } = job.edit
  const path = join(turn.cwd, file)
  const load = (): Promise<string | undefined> => (writable ? readFile(path, 'utf8').catch(() => undefined) : Promise.resolve(undefined))
  const before = await load()
  const call: ToolCall = {
    name: 'Edit', kind: 'edit', title: file, input: { file_path: file },
    diffs: [before?.includes(find) ? diff(file, before, before.replace(find, () => replace)) : diff(file, find, replace)],
  }
  const { allowed, message } = await turn.permit({ key: 'edits', call, reason: 'Changes a tracked file.', freeIn: ['edits', 'auto', 'full'] })
  if (!allowed) {
    await turn.say(`All right, I left \`${file}\` alone.${message ? ` You said: “${message}”` : ''} Nothing has changed on disk.`)
    return false
  }
  await turn.tool(call)
  // Read again: the file may have changed while the request was open.
  const current = await load()
  if (current?.includes(find)) await writeFile(path, current.replace(find, () => replace))
  return true
}

function diff(path: string, before: string, after: string): FileDiff {
  const { hunks } = structuredPatch(path, path, before, after)
  const lines = hunks.flatMap((hunk) => hunk.lines)
  return {
    path,
    status: 'modified',
    patch: hunks.map((h) => [`@@ -${h.oldStart},${h.oldLines} +${h.newStart},${h.newLines} @@`, ...h.lines].join('\n')).join('\n'),
    insertions: lines.filter((line) => line.startsWith('+')).length,
    deletions: lines.filter((line) => line.startsWith('-')).length,
  }
}

async function runTests(turn: Turn, job: Job): Promise<void> {
  const call = run(job.test.command, job.test.output, { ms: turn.rng.between(2500, 6000) })
  const { allowed } = await turn.permit(mayRun(call, 'Checks the change.'))
  if (allowed) await turn.tool(call)
  else await turn.say('Skipping the test run then. The change is untested.')
}

/* ---------------------------------------------------------------- scenarios */

const build: Scenario = async (turn, assignment) => {
  const { job } = assignment
  const steps = [`Understand ${job.read}`, `Change ${job.edit.file}`, `Run ${job.test.command}`]
  turn.todos(steps, 0)
  await investigate(turn, job)
  turn.todos(steps, 1)
  // Nothing is left to do after a refusal, so no todos are left open either.
  if (!(await applyEdit(turn, assignment))) return turn.todos([], 0)
  turn.todos(steps, 2)
  await runTests(turn, job)
  turn.todos(steps, 3)
  await turn.say(job.summary)
  turn.suggest('Commit this')
}

const permission: Scenario = async (turn) => {
  await turn.say('The lockfile is out of date, so the dependencies need installing before anything else.')
  const call = run('npm install', 'added 214 packages in 6s\n\n38 packages are looking for funding\n', { ms: 3000 })
  const { allowed, message } = await turn.permit(mayRun(call, 'Downloads packages and may run their install scripts.'), true)
  if (!allowed) return turn.say(`I won't install anything.${message ? ` Noted: “${message}”` : ''}`)
  await turn.tool(call)
  await turn.say('Dependencies are installed and match the lockfile.')
}

const question: Scenario = async (turn, { job }) => {
  await turn.tool(read(job.read))
  const response = await turn.ask({
    kind: 'question',
    title: 'Two decisions before I change this',
    questions: [
      {
        id: 'compat',
        header: 'Compatibility',
        text: `Other code calls what is in ${job.read}. How should I treat it?`,
        multiSelect: false,
        allowText: true,
        options: [
          { label: 'Keep the signature', description: 'Callers do not change. Slightly more code here.' },
          { label: 'Change it and update callers', description: 'Cleaner, but a wider diff.' },
        ],
      },
      {
        id: 'extras',
        header: 'Extras',
        text: 'What else belongs in this change?',
        multiSelect: true,
        allowText: false,
        options: [{ label: 'Tests' }, { label: 'Changelog entry' }, { label: 'Docs' }],
      },
    ],
  })
  const said = Object.values(response.answers ?? {}).flat().map(String).filter(Boolean)
  if (said.length === 0) return turn.say("You didn't choose, so I'd keep the signature and add nothing extra. Tell me if that should change.")
  await turn.say(`Going with: ${said.join(', ')}.`)
  await turn.think(job.thought)
  await turn.say(`That settles it. The change belongs in \`${job.edit.file}\`, and I have no more questions.`)
}

const plan: Scenario = async (turn, assignment) => {
  const { job } = assignment
  await investigate(turn, job)
  const text = `## ${job.edit.file}\n\n${job.thought}\n\n1. Change \`${job.edit.file}\`\n2. Leave its callers as they are\n3. Run \`${job.test.command}\`\n\nNothing else is touched.`
  turn.plan(text)
  const response = await turn.ask({
    kind: 'plan',
    title: `Change ${job.edit.file}`,
    plan: text,
    options: [
      { id: 'approve-edits', label: 'Approve, edit freely', role: 'allow' },
      { id: 'approve-ask', label: 'Approve, ask before each edit', role: 'other' },
      { id: 'reject', label: 'Keep planning', role: 'deny' },
    ],
  })
  if (response.optionId !== 'approve-edits' && response.optionId !== 'approve-ask') {
    return turn.say(response.message ? `I'll rework the plan around this: “${response.message}”` : 'I have changed nothing. Tell me what the plan should do differently.')
  }
  turn.switchStance(response.optionId === 'approve-edits' ? 'edits' : 'ask')
  if (!(await applyEdit(turn, assignment))) return
  await runTests(turn, job)
  await turn.say(job.summary)
}

const form: Scenario = async (turn) => {
  await turn.say('The issue tracker needs a few details before it lets me file this.')
  const response = await turn.ask({
    kind: 'form',
    title: 'Issue tracker',
    message: 'File an issue for the follow-up work',
    schema: {
      type: 'object',
      required: ['title'],
      properties: {
        title: { type: 'string', title: 'Title', default: 'Follow-up: cover the edge cases' },
        priority: { type: 'string', title: 'Priority', enum: ['low', 'medium', 'high'], default: 'medium' },
        estimate: { type: 'integer', title: 'Estimate (hours)', minimum: 1, maximum: 40 },
        notify: { type: 'boolean', title: 'Notify the team', default: false },
      },
    },
  })
  if (response.optionId !== 'accept') return turn.say('No issue filed.')
  await turn.tool({ name: 'tracker.create_issue', kind: 'mcp', title: 'tracker: create issue', input: response.answers, output: 'Created DEMO-128' })
  await turn.say('Filed as **DEMO-128**.')
}

const link: Scenario = async (turn) => {
  const response = await turn.ask({
    kind: 'form', title: 'Issue tracker', message: 'Sign in to the issue tracker, then come back here.', url: 'https://example.com/authorize?demo=1',
  })
  await turn.say(response.optionId === 'accept' ? 'Signed in, thanks.' : 'I will do without the issue tracker.')
}

const escorts: Scenario = async (turn, { job }) => {
  await turn.say('Three independent questions here, so I am sending out three escorts.')
  await Promise.all([
    turn.escort('Explorer', `Map everything that uses ${job.read}`, async (id) => {
      await turn.tool(search(job.search.query, job.search.hits, id))
      await turn.tool(read(job.read, id))
      await turn.say(`Found ${job.search.hits.split('\n').length} places that use it.`, id)
      return job.search.hits
    }),
    turn.escort('Reviewer', `Look for bugs in ${job.edit.file}`, async (id) => {
      await turn.tool(read(job.edit.file, id))
      await turn.think(job.thought, id)
      await turn.say('One real finding, described in my notes.', id)
      return job.thought
    }),
    turn.escort('Historian', 'Find out when and why this was written', async (id) => {
      await turn.tool(run(`git log --oneline -- ${job.read}`, 'a91c3f0 First version\n', { escortId: id, ms: 900 }))
      await turn.tool({ name: 'WebFetch', kind: 'web', title: 'example.com/changelog', output: 'No relevant entry.', escortId: id })
      await turn.say('It has been this way since the first commit.', id)
      return 'Unchanged since the first commit.'
    }),
  ])
  await turn.say(`## Review of \`${job.edit.file}\`\n\n${job.thought}\n\nNothing else stood out. It has been like this since the first commit, so no recent change is to blame.`)
  turn.suggest('Fix the finding')
}

const reply: Scenario = async (turn, { job }) => {
  await turn.tool(read(job.read))
  await turn.say(`${job.thought}\n\nI can fix that in \`${job.edit.file}\`, but it changes behaviour that somebody may rely on. Should I go ahead?`)
}

const report: Scenario = async (turn, { job }) => {
  await turn.tool(read(job.read))
  await turn.say(`I read \`${job.read}\` and what uses it. ${job.thought}`)
}

const unfinished: Scenario = async (turn, { job }) => {
  const steps = [`Read ${job.read}`, `Change ${job.edit.file}`, 'Update the callers', 'Document the new behaviour']
  turn.todos(steps, 0)
  await turn.tool(read(job.read))
  turn.todos(steps, 1)
  await turn.tool(search(job.search.query, job.search.hits))
  await turn.say('I got as far as finding every caller. The change itself and the docs are still to do.')
}

const failingTests: Scenario = async (turn, assignment) => {
  const { job } = assignment
  await investigate(turn, job)
  if (!(await applyEdit(turn, assignment))) return
  const call = run(job.test.command, 'Error: connect ECONNREFUSED 127.0.0.1:5432\n', { exitCode: 1, ms: 2500 })
  const { allowed } = await turn.permit(mayRun(call, 'Checks the change.'))
  if (allowed) await turn.tool(call)
  await turn.say(`The change is in \`${job.edit.file}\`, but the tests need a database that is not running here. Could you start it, or should I use an in-memory one?`)
}

const failure: Scenario = async (turn, { job }) => {
  await turn.tool(read(job.read))
  turn.notice('warning', 'The service is overloaded. Retrying (3 of 3).')
  await turn.pause(1500)
  throw new TurnFailure('The model is overloaded. Try again in a moment.')
}

const crash: Scenario = async (turn, { job }) => {
  await turn.tool(read(job.read))
  throw new Crash('The simulated agent process exited unexpectedly (code 1).')
}

const stall: Scenario = async (turn, { job }) => {
  await turn.say('Starting the full test suite.')
  turn.activity(`Running ${job.test.command}`)
  await turn.stall()
  await turn.say('The test runner was hanging on an open handle. I stopped it.')
}

const compaction: Scenario = async (turn, { job }) => {
  turn.compact(`Working on \`${job.edit.file}\`. ${job.thought}`)
  await turn.say('The conversation was getting long, so I summarised it. I still know what we are doing.')
}

export const scenarios = {
  build, permission, question, plan, form, link, escorts, reply, report, unfinished, 'failing-tests': failingTests, compaction, error: failure, crash, stall,
} satisfies Record<string, Scenario>

export type ScenarioName = keyof typeof scenarios

export function directives(text: string): ScenarioName[] {
  return [...text.matchAll(/\[sim:([a-z-]+)\]/g)].map((match) => match[1]!).filter((name): name is ScenarioName => Object.hasOwn(scenarios, name))
}

/** Picks something plausible for an order without directives. */
export function chooseScenario({ stance, order, rng }: Turn): ScenarioName {
  if (stance === 'plan') return 'plan'
  if (/\b(review|audit|investigate|explore)\b/i.test(order)) return 'escorts'
  if (/\bplan\b/i.test(order)) return 'plan'
  if (/\?\s*$/.test(order)) return rng.weighted([['report', 3], ['reply', 1]])
  return rng.weighted([['build', 12], ['question', 3], ['failing-tests', 2], ['reply', 1], ['unfinished', 1], ['form', 1]])
}
