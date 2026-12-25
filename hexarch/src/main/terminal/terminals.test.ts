import { afterEach, expect, it } from 'vitest'
import { Terminals } from './terminals'

const env = { PATH: '/usr/bin:/bin' }
const output = new Map<string, string>()
const exits = new Map<string, number>()
const terminals = new Terminals({
  data: (id, data) => output.set(id, (output.get(id) ?? '') + data),
  exit: (id, code) => exits.set(id, code),
})
const sh = (script: string, gone?: () => void) => terminals.open({ file: '/bin/sh', args: ['-c', script], env, cwd: '/tmp' }, 80, 24, gone)

async function until(check: () => unknown): Promise<void> {
  for (let i = 0; i < 300 && !check(); i++) await new Promise((r) => setTimeout(r, 10))
  expect(check()).toBeTruthy()
}

afterEach(() => terminals.dispose())

it('holds output until attached, then delivers it before the exit', async () => {
  const id = sh('echo early; exit 3')
  await new Promise((r) => setTimeout(r, 150))
  expect(output.get(id)).toBeUndefined()
  terminals.attach(id)
  expect(output.get(id)).toContain('early')
  await until(() => exits.has(id))
  expect(exits.get(id)).toBe(3)
})

it('round-trips input and size', async () => {
  const id = sh('read line; echo "got $line"; stty size')
  terminals.attach(id)
  terminals.resize(id, 100, 40)
  terminals.write(id, 'hello\r')
  await until(() => output.get(id)?.includes('40 100'))
  expect(output.get(id)).toContain('got hello')
})

it('says when the process is gone, whether it ended or was closed', async () => {
  let gone = 0
  sh('exit 0', () => gone++)
  await until(() => gone === 1)
  const id = sh("trap 'sleep 0.2; exit' HUP; echo ready; while :; do sleep 0.05; done", () => gone++)
  terminals.attach(id)
  await until(() => output.get(id)?.includes('ready'))
  terminals.close(id)
  expect(gone).toBe(1)
  await until(() => gone === 2)
})

it('dispose kills even what ignores SIGHUP', async () => {
  const id = sh("trap '' HUP; echo pid=$$; while :; do sleep 0.1; done")
  terminals.attach(id)
  await until(() => output.get(id)?.includes('pid='))
  const pid = Number(/pid=(\d+)/.exec(output.get(id)!)![1])
  await terminals.dispose()
  await until(() => { try { process.kill(pid, 0); return false } catch { return true } })
  expect(exits.has(id)).toBe(false)
})
