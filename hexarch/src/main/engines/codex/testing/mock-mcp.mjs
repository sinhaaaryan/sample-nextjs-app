// A minimal stdio MCP server with one plain tool and two that ask the user something first.
import { createInterface } from 'node:readline'

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
const text = (value) => ({ content: [{ type: 'text', text: value }] })
const waiting = new Map()
let serial = 0

function elicit(params) {
  const id = `elicit-${++serial}`
  send({ id, method: 'elicitation/create', params })
  return new Promise((resolve) => waiting.set(id, resolve))
}

const tools = {
  echo: async ({ text: value }) => text(`echo: ${value}`),
  ask_form: async () =>
    text(JSON.stringify(await elicit({
      message: 'Where should this deploy?',
      requestedSchema: {
        type: 'object',
        properties: { region: { type: 'string', enum: ['eu', 'us'] }, dryRun: { type: 'boolean' } },
        required: ['region'],
      },
    }))),
  ask_url: async () =>
    text(JSON.stringify(await elicit({ mode: 'url', message: 'Please sign in', url: 'https://example.com/auth', elicitationId: 'e1' }))),
}

createInterface({ input: process.stdin }).on('line', async (line) => {
  const message = JSON.parse(line)
  if (!message.method) {
    waiting.get(message.id)?.(message.result ?? message.error)
    waiting.delete(message.id)
  } else if (message.method === 'initialize') {
    send({
      id: message.id,
      result: { protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0.0' } },
    })
  } else if (message.method === 'tools/list') {
    send({
      id: message.id,
      result: {
        tools: Object.keys(tools).map((name) => ({
          name,
          description: name,
          inputSchema: { type: 'object', properties: name === 'echo' ? { text: { type: 'string' } } : {} },
          annotations: { readOnlyHint: name !== 'echo' },
        })),
      },
    })
  } else if (message.method === 'tools/call') {
    send({ id: message.id, result: await tools[message.params.name](message.params.arguments ?? {}) })
  } else if (message.id !== undefined) {
    send({ id: message.id, error: { code: -32601, message: 'not supported' } })
  }
})
