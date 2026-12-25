import { readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { structuredPatch } from 'diff'
import type { FileDiff } from '@shared/types'

/**
 * What is on disk where an agent asks to write. Tools only say what they would put there, so whatever they
 * would replace, or where a link takes them, has to be looked up for the user.
 */

const MAX_SHOWN = 2_000_000

export interface OnDisk {
  /** Null when there is no such file, undefined when it cannot be shown. */
  text: string | null | undefined
  /** Why it cannot be shown. */
  hidden?: string
}

export function onDisk(path: string): OnDisk {
  try {
    const found = statSync(path)
    // Reading a pipe or a device might never end.
    if (!found.isFile()) return { text: undefined, hidden: 'it is not a regular file' }
    if (found.size > MAX_SHOWN) return { text: undefined, hidden: 'its current contents are too large to show' }
    return { text: readFileSync(path, 'utf8') }
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? { text: null } : { text: undefined, hidden: 'its current contents cannot be read' }
  }
}

/** Where a path really leads, if a link on the way takes it elsewhere. Links above the project do not count. */
export function linkTarget(path: string, cwd: string): string | undefined {
  const absolute = resolve(cwd, path)
  const inside = relative(cwd, absolute)
  const expected = inside.startsWith('..') ? absolute : join(follow(cwd), inside)
  const real = follow(absolute)
  // macOS keeps /tmp, /var and /etc in /private.
  return real === expected || real === `/private${expected}` ? undefined : real
}

/** Like realpath, but also for files that do not exist yet. */
function follow(path: string, depth = 0): string {
  try {
    return realpathSync(path)
  } catch {
    const parent = dirname(path)
    if (parent === path || depth > 40) return path
    const folder = follow(parent, depth + 1)
    try {
      return follow(resolve(folder, readlinkSync(path)), depth + 1)
    } catch {
      return join(folder, basename(path))
    }
  }
}

export interface Hunk {
  oldStart: number
  oldLines: number
  newStart: number
  newLines: number
  lines: string[]
}

export function fromHunks(path: string, hunks: Hunk[], status: FileDiff['status']): FileDiff {
  let insertions = 0
  let deletions = 0
  const parts = hunks.map((hunk) => {
    for (const line of hunk.lines) {
      if (line.startsWith('+')) insertions++
      else if (line.startsWith('-')) deletions++
    }
    return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@\n${hunk.lines.join('\n')}`
  })
  return { path, patch: parts.join('\n'), status, insertions, deletions }
}

/** `before` is null for a file that does not exist yet. */
export function diffTexts(path: string, before: string | null, after: string): FileDiff {
  const patch = structuredPatch(path, path, before ?? '', after, undefined, undefined, { context: 3 })
  return fromHunks(path, patch.hunks, before === null ? 'added' : 'modified')
}
