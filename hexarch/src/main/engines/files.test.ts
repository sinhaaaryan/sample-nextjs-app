import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, describe, expect, it } from 'vitest'
import { linkTarget, onDisk } from './files'

const root = realpathSync(mkdtempSync(join(tmpdir(), 'hexarch-files-')))
const project = join(root, 'project')
const at = (...parts: string[]) => join(root, ...parts)
mkdirSync(project)
mkdirSync(at('other'))
writeFileSync(at('other', 'secret'), 'x')
writeFileSync(at('project', 'plain'), 'x')
symlinkSync(at('other', 'secret'), at('project', 'to-file'))
symlinkSync('../other', at('project', 'to-folder'))
symlinkSync('../other/not-yet', at('project', 'dangling'))
symlinkSync('loop', at('project', 'loop'))
symlinkSync(project, at('alias'))
afterAll(() => rmSync(root, { recursive: true }))

describe('links', () => {
  it('are followed, also to files that do not exist yet', () => {
    expect(linkTarget('to-file', project)).toBe(at('other', 'secret'))
    expect(linkTarget(at('project', 'to-folder', 'deep', 'new'), project)).toBe(at('other', 'deep', 'new'))
    expect(linkTarget('dangling', project)).toBe(at('other', 'not-yet'))
    expect(linkTarget(at('alias', 'plain'), project)).toBe(at('project', 'plain'))
  })

  it('are not mentioned when there are none, or only above the project', () => {
    for (const path of ['plain', 'new/file', at('project', 'plain'), at('other', 'secret')]) expect(linkTarget(path, project)).toBeUndefined()
    expect(linkTarget(at('alias', 'plain'), at('alias'))).toBeUndefined()
    expect(() => linkTarget('loop', project)).not.toThrow()
  })
})

it('says why contents are not shown', () => {
  expect(onDisk(at('project', 'plain'))).toEqual({ text: 'x' })
  expect(onDisk(at('project', 'nothing'))).toEqual({ text: null })
  expect(onDisk(project)).toEqual({ text: undefined, hidden: 'it is not a regular file' })
  truncateSync(at('other', 'secret'), 3_000_000)
  expect(onDisk(at('project', 'to-file')).hidden).toContain('too large')
})
