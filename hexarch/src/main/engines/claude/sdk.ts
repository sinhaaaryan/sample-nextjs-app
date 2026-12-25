import * as agentSdk from '@anthropic-ai/claude-agent-sdk'
import type { Todo, TranscriptItem } from '@shared/types'
import { readHistory } from './history'

/** What the adapter uses of the SDK, in one place so that tests can stand in for it. */
export interface ClaudeSdk extends Pick<typeof agentSdk, 'query' | 'listSessions' | 'getSessionMessages' | 'getSessionInfo' | 'forkSession' | 'deleteSession' | 'renameSession'> {
  history(sessionId: string, cwd: string): Promise<{ items: TranscriptItem[]; todos: Todo[] }>
}

async function history(sessionId: string, dir: string): ReturnType<ClaudeSdk['history']> {
  const [messages, agents] = await Promise.all([
    agentSdk.getSessionMessages(sessionId, { dir, includeSystemMessages: true }),
    agentSdk.listSubagents(sessionId, { dir }).catch(() => []),
  ])
  const subagents = await Promise.all(agents.map(async (agentId) => ({
    agentId,
    messages: await agentSdk.getSubagentMessages(sessionId, agentId, { dir }).catch(() => []),
  })))
  return readHistory(messages, dir, subagents)
}

const { query, listSessions, getSessionMessages, getSessionInfo, forkSession, deleteSession, renameSession } = agentSdk
export const realSdk: ClaudeSdk = { query, listSessions, getSessionMessages, getSessionInfo, forkSession, deleteSession, renameSession, history }
