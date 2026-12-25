import type { ModelUsage } from '@anthropic-ai/claude-agent-sdk'
import type { Usage } from '@shared/types'

/** Token counts as the Messages API reports them. */
export interface ApiUsage {
  input_tokens?: number | null
  output_tokens?: number | null
  cache_creation_input_tokens?: number | null
  cache_read_input_tokens?: number | null
}

const NOTHING: Required<Usage> = { inputTokens: 0, outputTokens: 0, cachedTokens: 0, costUsd: 0 }
const FIELDS = ['inputTokens', 'outputTokens', 'cachedTokens', 'costUsd'] as const

export function contextTokens(usage: ApiUsage): number {
  return (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0) + (usage.cache_read_input_tokens ?? 0) + (usage.output_tokens ?? 0)
}

function totals(models: Record<string, ModelUsage>, costUsd: number): Required<Usage> {
  const sum = { ...NOTHING, costUsd }
  for (const model of Object.values(models)) {
    sum.inputTokens += model.inputTokens + model.cacheCreationInputTokens
    sum.outputTokens += model.outputTokens
    sum.cachedTokens += model.cacheReadInputTokens
  }
  return sum
}

/**
 * Turns Claude Code's running totals into deltas. Results carry totals that include subagents and internal
 * calls, but only at the end of a turn, so the main thread's messages are counted as they finish and the
 * result adds the rest. `cachedTokens` are cache reads only; writes to the cache count as input.
 */
export class UsageMeter {
  private counted: Required<Usage> | undefined

  /** `known`: whether this is a new conversation. A resumed one starts from totals of earlier runs. */
  constructor(known: boolean) {
    this.counted = known ? { ...NOTHING } : undefined
  }

  baseline(models: Record<string, ModelUsage>, costUsd: number): void {
    this.counted = totals(models, costUsd)
  }

  /** The conversation was cleared, which restarts the totals. */
  reset(): void {
    this.counted = { ...NOTHING }
  }

  message(usage: ApiUsage): Usage | undefined {
    const delta = {
      inputTokens: (usage.input_tokens ?? 0) + (usage.cache_creation_input_tokens ?? 0),
      outputTokens: usage.output_tokens ?? 0,
      cachedTokens: usage.cache_read_input_tokens ?? 0,
    }
    if (delta.inputTokens + delta.outputTokens + delta.cachedTokens === 0) return undefined
    if (this.counted) {
      this.counted.inputTokens += delta.inputTokens
      this.counted.outputTokens += delta.outputTokens
      this.counted.cachedTokens += delta.cachedTokens
    }
    return delta
  }

  result(models: Record<string, ModelUsage>, costUsd: number): Usage | undefined {
    const total = totals(models, costUsd)
    // Startup failures report zeros; taking those as totals would count everything again next time.
    if (FIELDS.every((field) => total[field] === 0)) return undefined
    const before = this.counted
    if (!before) {
      this.counted = total
      return undefined
    }
    const delta = { ...NOTHING }
    for (const field of FIELDS) {
      delta[field] = Math.max(0, total[field] - before[field])
      before[field] = Math.max(total[field], before[field])
    }
    return FIELDS.some((field) => delta[field] > 0) ? delta : undefined
  }
}
