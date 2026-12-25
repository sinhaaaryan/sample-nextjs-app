import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

/**
 * A scripted stand-in for the OpenAI Responses API, enough for the real codex binary to run whole turns.
 *
 * A test registers a script under a name and puts `[[name]]` in the prompt. Every model request whose input
 * last mentions that marker consumes the next reply of the script, so several threads can run at once without
 * their replies mixing. A script that has run out answers with a plain message.
 */

export type MockStep =
  | { type: 'message'; text: string; chunks?: number; delayMs?: number }
  | { type: 'reasoning'; summary: string }
  | { type: 'function'; name: string; args: unknown; namespace?: string }
  | { type: 'custom'; name: string; input: string }
  | { type: 'web_search'; query: string }

export type MockReply =
  | { steps: MockStep[]; usage?: { input: number; cached?: number; output: number }; holdMs?: number }
  | { httpStatus: number; body: unknown }
  | { failed: { code: string; message: string } }

export interface MockRequest {
  path: string
  headers: IncomingMessage['headers']
  body: Record<string, unknown>
}

export interface MockResponses {
  url: string
  requests: MockRequest[]
  script(name: string, replies: MockReply[]): void
  close(): Promise<void>
}

export const say = (text: string, options: { chunks?: number; delayMs?: number } = {}): MockReply => ({
  steps: [{ type: 'message', text, ...options }],
})

export const call = (name: string, args: unknown, namespace?: string): MockReply => ({
  steps: [{ type: 'function', name, args, ...(namespace ? { namespace } : {}) }],
})

export const patch = (input: string): MockReply => ({ steps: [{ type: 'custom', name: 'apply_patch', input }] })

export async function startMockResponses(): Promise<MockResponses> {
  const scripts = new Map<string, MockReply[]>()
  const requests: MockRequest[] = []
  let serial = 0

  const server = createServer((request, response) => {
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => chunks.push(chunk))
    request.on('end', () => {
      const path = request.url ?? ''
      if (request.method !== 'POST' || !path.endsWith('/responses')) {
        response.writeHead(404, { 'content-type': 'application/json' }).end('{"error":{"message":"not mocked"}}')
        return
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>
      requests.push({ path, headers: request.headers, body })
      const reply = next(messagesOf(body.input)) ?? say('Nothing more to do.')
      void play(reply, response, () => `${++serial}`)
    })
  })

  function next(input: string): MockReply | undefined {
    let latest: { name: string; at: number } | undefined
    for (const name of scripts.keys()) {
      const at = input.lastIndexOf(`[[${name}]]`)
      if (at >= 0 && (!latest || at > latest.at)) latest = { name, at }
    }
    return latest && scripts.get(latest.name)?.shift()
  }

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`,
    requests,
    script: (name, replies) => void scripts.set(name, [...replies]),
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections()
        server.close(() => resolve())
      }),
  }
}

/** Tool calls are left out: a parent that spawns an agent quotes that agent's marker in the call. */
function messagesOf(input: unknown): string {
  const items = Array.isArray(input) ? (input as { type?: string }[]) : []
  return JSON.stringify(items.filter((item) => !/_call(_output)?$/.test(item.type ?? '')))
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function play(reply: MockReply, response: ServerResponse, nextId: () => string): Promise<void> {
  if ('httpStatus' in reply) {
    response.writeHead(reply.httpStatus, { 'content-type': 'application/json' }).end(JSON.stringify(reply.body))
    return
  }
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' })
  const emit = (type: string, data: Record<string, unknown>) => {
    if (!response.destroyed) response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
  }
  const id = `resp_${nextId()}`
  emit('response.created', { response: { id } })
  if ('failed' in reply) {
    emit('response.failed', { response: { id, status: 'failed', error: reply.failed } })
    response.end()
    return
  }

  for (const [index, step] of reply.steps.entries()) {
    const finish = (item: Record<string, unknown>) => emit('response.output_item.done', { output_index: index, item })
    const start = (item: Record<string, unknown>) => emit('response.output_item.added', { output_index: index, item })
    if (step.type === 'message') {
      const item = { type: 'message', role: 'assistant', id: `msg_${nextId()}` }
      start({ ...item, content: [] })
      const size = Math.max(1, Math.ceil(step.text.length / (step.chunks ?? 1)))
      for (let at = 0; at < step.text.length; at += size) {
        if (step.delayMs) await sleep(step.delayMs)
        if (response.destroyed) return
        emit('response.output_text.delta', { item_id: item.id, output_index: index, content_index: 0, delta: step.text.slice(at, at + size) })
      }
      finish({ ...item, content: [{ type: 'output_text', text: step.text, annotations: [] }] })
    } else if (step.type === 'reasoning') {
      const item = { type: 'reasoning', id: `rs_${nextId()}` }
      start({ ...item, summary: [] })
      emit('response.reasoning_summary_part.added', { item_id: item.id, output_index: index, summary_index: 0 })
      emit('response.reasoning_summary_text.delta', { item_id: item.id, output_index: index, summary_index: 0, delta: step.summary })
      finish({ ...item, summary: [{ type: 'summary_text', text: step.summary }] })
    } else if (step.type === 'function') {
      finish({
        type: 'function_call', id: `fc_${nextId()}`, call_id: `call_${nextId()}`, name: step.name,
        ...(step.namespace ? { namespace: step.namespace } : {}), arguments: JSON.stringify(step.args),
      })
    } else if (step.type === 'custom') {
      finish({ type: 'custom_tool_call', id: `ctc_${nextId()}`, call_id: `call_${nextId()}`, name: step.name, input: step.input })
    } else {
      const item = { type: 'web_search_call', id: `ws_${nextId()}` }
      start({ ...item, status: 'in_progress' })
      finish({ ...item, status: 'completed', action: { type: 'search', query: step.query } })
    }
  }
  if (reply.holdMs) await sleep(reply.holdMs)
  const usage = reply.usage ?? { input: 1000, cached: 200, output: 50 }
  emit('response.completed', {
    response: {
      id,
      usage: {
        input_tokens: usage.input,
        input_tokens_details: { cached_tokens: usage.cached ?? 0 },
        output_tokens: usage.output,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: usage.input + usage.output,
      },
    },
  })
  response.end()
}
