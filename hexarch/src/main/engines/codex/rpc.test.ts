import { afterEach, describe, expect, it, vi } from 'vitest'
import { Rpc, type RpcHandlers } from './rpc'

function connect() {
  const sent: { id?: number; method?: string }[] = []
  const got: unknown[][] = []
  const handlers: RpcHandlers = {
    send: (line) => void sent.push(JSON.parse(line)),
    notification: (...args) => void got.push(['notification', ...args]),
    request: (...args) => void got.push(['request', ...args]),
    garbage: (line) => void got.push(['garbage', line]),
  }
  return { rpc: new Rpc(handlers), sent, got }
}

describe('Rpc', () => {
  afterEach(() => vi.useRealTimers())

  it('reads messages however they are cut up', async () => {
    const { rpc, sent, got } = connect()
    const answer = rpc.request('a')
    const text = '{"id":1,"result":{"x":1}}\n{"method":"n","params":{"y":2}}\nnoise\n{"id":"s","method":"q","params":{}}\n'
    for (const char of text) rpc.receive(char)
    expect(sent).toEqual([{ id: 1, method: 'a' }])
    expect(await answer).toEqual({ x: 1 })
    expect(got).toEqual([['notification', 'n', { y: 2 }], ['garbage', 'noise'], ['request', 's', 'q', {}]])
  })

  it('passes on errors', async () => {
    const { rpc } = connect()
    const answer = rpc.request('a')
    rpc.receive('{"id":1,"error":{"code":-32600,"message":"no"}}\n')
    await expect(answer).rejects.toMatchObject({ name: 'RpcError', code: -32600, message: 'no' })
  })

  it('gives up after a while and ignores the late answer', async () => {
    vi.useFakeTimers()
    const { rpc } = connect()
    const answer = expect(rpc.request('slow', {}, 5000)).rejects.toThrow('did not answer slow within 5 seconds')
    await vi.advanceTimersByTimeAsync(5000)
    await answer
    rpc.receive('{"id":1,"result":{}}\n')
  })

  it('fails everything once the server is gone', async () => {
    const { rpc, sent } = connect()
    const answer = rpc.request('a')
    rpc.fail(new Error('gone'))
    await expect(answer).rejects.toThrow('gone')
    await expect(rpc.request('b')).rejects.toThrow('gone')
    rpc.respond(1, {})
    expect(sent).toHaveLength(1)
  })
})
