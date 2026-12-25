import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { cleanEnv, commonBinDirs, findBinary, parseMarked, readShellEnv, shellInvocation } from './shell-env'

let home: string
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "hexarch env'")) })
afterEach(() => rm(home, { recursive: true, force: true }))

async function script(path: string, body: string): Promise<string> {
  await mkdir(join(path, '..'), { recursive: true })
  await writeFile(path, `#!/bin/sh\n${body}\n`)
  await chmod(path, 0o755)
  return path
}

describe('parseMarked', () => {
  it('ignores what a profile prints around the environment', () => {
    const json = JSON.stringify({ PATH: '/a:/b', CERT: 'line 1\nline 2=x', N: 1 })
    expect(parseMarked(`Welcome!\n\x1b[0mMM${json}MMbye`, 'MM')).toEqual({ PATH: '/a:/b', CERT: 'line 1\nline 2=x' })
  })

  it('throws when there is nothing between the markers', () => {
    expect(() => parseMarked('just noise', 'MM')).toThrow()
    expect(() => parseMarked('MM{"PATH"', 'MM')).toThrow()
    expect(() => parseMarked('MMnullMM', 'MM')).toThrow()
  })
})

it('cleanEnv drops our own and the launching session\'s variables', () => {
  expect(cleanEnv({
    PATH: '/bin', ELECTRON_RUN_AS_NODE: '1', ELECTRON_RENDERER_URL: 'x', CLAUDECODE: '1', npm_config_prefix: '/x', SHLVL: '2', ANTHROPIC_API_KEY: 'k', U: undefined,
  })).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: 'k' })
})

it('csh gets no login flag it would reject', () => {
  expect(shellInvocation('/bin/tcsh', '/node', 'M')[0]).toBe('-ic')
  expect(shellInvocation('/bin/zsh', '/node', 'M')[0]).toBe('-ilc')
})

describe('readShellEnv', () => {
  const log = (): void => {}

  it('reads a noisy shell and keeps what the profile exports', async () => {
    const shell = await script(join(home, 'shell'), [
      'echo "motd"', 'export CLAUDE_CODE_USE_BEDROCK=1', 'export MULTI="a\nb"', 'export PATH="/profile/bin:$PATH"',
      '[ "$1" = "-ilc" ] || exit 9', 'eval "$2"', 'echo "bye"', 'sleep 30 &',
    ].join('\n'))
    const env = await readShellEnv({ shell, home, log, base: { PATH: process.env.PATH, CLAUDE_CODE_SESSION_ID: 's', CLAUDECODE: '1' } })
    expect(env.PATH!.startsWith('/profile/bin:')).toBe(true)
    expect(env).toMatchObject({ CLAUDE_CODE_USE_BEDROCK: '1', MULTI: 'a\nb' })
    for (const key of ['CLAUDE_CODE_SESSION_ID', 'CLAUDECODE', 'ELECTRON_RUN_AS_NODE']) expect(env).not.toHaveProperty(key)
  })

  it('works with the real sh', async () => {
    const env = await readShellEnv({ shell: '/bin/bash', home, log, base: { PATH: '/usr/bin:/bin', HOME: home, MARK: "it's" } })
    expect(env.MARK).toBe("it's")
  })

  it('falls back when the shell hangs, fails or does not exist', async () => {
    await mkdir(join(home, '.local/bin'), { recursive: true })
    const hangs = await script(join(home, 'hangs'), 'sleep 30')
    const fails = await script(join(home, 'fails'), 'exit 3')
    for (const shell of [hangs, fails, join(home, 'missing')]) {
      const messages: string[] = []
      const env = await readShellEnv({ shell, home, timeoutMs: 300, base: { PATH: '/usr/bin', KEEP: '1' }, log: (m) => messages.push(m) })
      expect(env.KEEP).toBe('1')
      expect(env.PATH!.split(':')).toEqual(expect.arrayContaining(['/usr/bin', join(home, '.local/bin')]))
      expect(messages).toHaveLength(1)
    }
  })
})

it('commonBinDirs prefers the newest node version', async () => {
  for (const version of ['v9.1.0', 'v22.3.0']) await mkdir(join(home, '.nvm/versions/node', version, 'bin'), { recursive: true })
  const dirs = (await commonBinDirs(home)).filter((dir) => dir.includes('.nvm'))
  expect(dirs.map((dir) => dir.split('/').at(-2))).toEqual(['v22.3.0', 'v9.1.0'])
})

describe('findBinary', () => {
  it('searches the PATH in order and skips what cannot run', async () => {
    await mkdir(join(home, 'a/claude'), { recursive: true })
    await mkdir(join(home, 'b'))
    await writeFile(join(home, 'b/claude'), '')
    const good = await script(join(home, 'c/claude'), '')
    expect(await findBinary('claude', { PATH: ['a', 'b', 'c'].map((d) => join(home, d)).join(':') })).toBe(good)
    expect(await findBinary('codex', { PATH: join(home, 'c') })).toBeUndefined()
  })

  it('honours an override, even a broken one', async () => {
    const good = await script(join(home, 'c/claude'), '')
    const env = { PATH: join(home, 'c'), HOME: home }
    expect(await findBinary('claude', env, '~/c/claude')).toBe(good)
    expect(await findBinary('claude', env, '/nope/claude')).toBeUndefined()
    expect(await findBinary('claude', env, '  ')).toBe(good)
  })
})
