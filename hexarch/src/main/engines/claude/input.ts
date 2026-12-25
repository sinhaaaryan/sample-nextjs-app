import type { SDKUserMessage } from '@anthropic-ai/claude-agent-sdk'
import type { OrderInput } from '@shared/engine'

/** The prompt of a long-lived query: messages are added while Claude Code reads from the other end. */
export class InputQueue implements AsyncIterable<SDKUserMessage> {
  private readonly waiting: SDKUserMessage[] = []
  private wake: (() => void) | undefined
  private ended = false

  push(message: SDKUserMessage): void {
    this.waiting.push(message)
    this.wake?.()
  }

  end(): void {
    this.ended = true
    this.wake?.()
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<SDKUserMessage, void> {
    while (true) {
      const next = this.waiting.shift()
      if (next) yield next
      else if (this.ended) return
      else await new Promise<void>((resolve) => { this.wake = resolve })
    }
  }
}

export function userMessage({ id, text, images = [] }: OrderInput, steering: boolean): SDKUserMessage {
  const pictures = images.map((image) => ({ type: 'image' as const, source: { type: 'base64' as const, media_type: image.mediaType, data: image.data } }))
  return {
    type: 'user',
    // The id doubles as the checkpoint to rewind or fork from later.
    uuid: id as SDKUserMessage['uuid'],
    message: { role: 'user', content: pictures.length === 0 ? text : [...pictures, ...(text ? [{ type: 'text' as const, text }] : [])] },
    parent_tool_use_id: null,
    origin: { kind: 'human' },
    ...(steering ? { priority: 'next' as const } : {}),
  }
}

export async function within<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
  try {
    return await Promise.race([promise, timeout])
  } finally {
    clearTimeout(timer)
  }
}
