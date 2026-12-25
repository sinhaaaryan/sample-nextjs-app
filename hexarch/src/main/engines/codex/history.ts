import { realpath } from 'node:fs/promises'
import type { PastSession } from '@shared/types'
import { excerpt } from '@shared/util'
import type { Page, Thread, Turn } from './protocol'
import type { CodexServer } from './server'

const MAX_SESSIONS = 200
const PAGE = 50

/** All turns of a thread, oldest first. */
export async function readTurns(server: CodexServer, threadId: string): Promise<Turn[]> {
  if (!(await server.supports('thread/turns/list'))) {
    const { thread } = await server.request<{ thread: Thread }>('thread/read', { threadId, includeTurns: true })
    return thread.turns ?? []
  }
  const turns: Turn[] = []
  let cursor: string | null | undefined
  do {
    const page: Page<Turn> = await server.request('thread/turns/list', { threadId, limit: PAGE, sortDirection: 'asc', itemsView: 'full', ...(cursor ? { cursor } : {}) })
    turns.push(...page.data)
    cursor = page.nextCursor
  } while (cursor)
  return turns
}

export async function listThreads(server: CodexServer, cwd: string): Promise<PastSession[]> {
  // Codex records the path a session was started with, which may or may not have symlinks in it.
  const real = await realpath(cwd).catch(() => cwd)
  const cwds = real === cwd ? cwd : [cwd, real]
  const threads: Thread[] = []
  let cursor: string | null | undefined
  do {
    // An empty provider list means all of them; without it, only those of the configured one are listed.
    const page: Page<Thread> = await server.request('thread/list', { cwd: cwds, modelProviders: [], sortKey: 'updated_at', limit: PAGE, ...(cursor ? { cursor } : {}) })
    threads.push(...page.data)
    cursor = page.nextCursor
  } while (cursor && threads.length < MAX_SESSIONS)
  return threads.map((thread) => ({
    engine: 'codex',
    sessionId: thread.id,
    title: thread.name || excerpt(thread.preview ?? '') || 'Untitled session',
    updatedAt: (thread.updatedAt ?? thread.createdAt ?? 0) * 1000,
    ...(thread.gitInfo?.branch ? { branch: thread.gitInfo.branch } : {}),
    ...(thread.cwd ? { cwd: thread.cwd } : {}),
  }))
}
