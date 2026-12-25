import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { listFiles } from './git'

const FRESH_MS = 10_000
const MAX_WALK = 20_000
const MAX_RESULTS = 50
const SKIP = new Set(['node_modules', 'dist', 'build', 'out', 'target', 'vendor', 'venv', '__pycache__', 'Library'])

/** Without git there are no ignore rules, so this skips what is hidden or usually generated. */
async function walk(root: string): Promise<string[]> {
  const files: string[] = []
  const dirs = ['']
  for (let i = 0; i < dirs.length && files.length < MAX_WALK && i < MAX_WALK; i++) {
    const dir = dirs[i]!
    for (const entry of await readdir(join(root, dir), { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.') || SKIP.has(entry.name)) continue
      const path = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory()) dirs.push(path)
      else if (entry.isFile() && files.length < MAX_WALK) files.push(path)
    }
  }
  return files
}

/** Lower is better; undefined is no match. */
function score(path: string, query: string): number | undefined {
  const lower = path.toLowerCase()
  const base = lower.slice(lower.lastIndexOf('/') + 1)
  if (base === query || lower === query) return 0
  if (base.startsWith(query)) return 1
  if (base.includes(query)) return 2
  if (lower.includes(query)) return 3
  let from = lower.length - base.length
  let loose = false
  for (let attempt = 0; attempt < 2; attempt++) {
    let at = attempt === 0 ? from : 0
    let found = true
    for (const char of query) {
      const next = lower.indexOf(char, at)
      if (next < 0) {
        found = false
        break
      }
      at = next + 1
    }
    if (found) return loose ? 5 : 4
    loose = true
  }
  return undefined
}

export function matchFiles(files: readonly string[], query: string, limit = MAX_RESULTS): string[] {
  const wanted = query.trim().toLowerCase().replace(/^\.?\//, '').replace(/\s+/g, '')
  const depth = (path: string): number => path.split('/').length
  const hits: { path: string; rank: number }[] = []
  for (const path of files) {
    const rank = wanted === '' ? depth(path) : score(path, wanted)
    if (rank !== undefined) hits.push({ path, rank })
  }
  hits.sort((a, b) => a.rank - b.rank || a.path.length - b.path.length || (a.path < b.path ? -1 : 1))
  return hits.slice(0, limit).map((hit) => hit.path)
}

/** File lists per directory. A slightly old list is served at once while a new one is read. */
export class FileIndex {
  private readonly cache = new Map<string, { files: string[]; at: number }>()
  private readonly loading = new Map<string, Promise<string[]>>()

  async query(dir: string, query: string): Promise<string[]> {
    const known = this.cache.get(dir)
    if (!known) return matchFiles(await this.load(dir), query)
    if (Date.now() - known.at > FRESH_MS) void this.load(dir)
    return matchFiles(known.files, query)
  }

  /** After agents worked there. */
  invalidate(dir: string): void {
    this.cache.delete(dir)
  }

  private load(dir: string): Promise<string[]> {
    const running = this.loading.get(dir)
    if (running) return running
    const load = (async () => {
      try {
        const files = (await listFiles(dir)) ?? (await walk(dir))
        this.cache.set(dir, { files, at: Date.now() })
        return files
      } finally {
        this.loading.delete(dir)
      }
    })()
    this.loading.set(dir, load)
    return load
  }
}
