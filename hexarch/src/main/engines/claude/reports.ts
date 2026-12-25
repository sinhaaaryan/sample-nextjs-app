import type { SDKControlGetContextUsageResponse, SDKControlGetUsageResponse } from '@anthropic-ai/claude-agent-sdk'
import { planLimits } from './features'
import { tokens } from './translate'

const cell = (text: string): string => text.replaceAll('|', '\\|')

function table(head: [string, ...string[]], rows: string[][]): string {
  return [head, head.map(() => '---'), ...rows].map((row) => `| ${row.map(cell).join(' | ')} |`).join('\n')
}

const byTokens = <T extends { tokens: number }>(rows: T[]): T[] => rows.filter((row) => row.tokens > 0).sort((a, b) => b.tokens - a.tokens)

export function contextReport(usage: SDKControlGetContextUsageResponse): string {
  const share = (count: number): string => `${((count / usage.maxTokens) * 100).toFixed(1)}%`
  const parts = [
    `**${tokens(usage.totalTokens)} of ${tokens(usage.maxTokens)} tokens** (${usage.percentage}%) with ${usage.model}`,
    table(['Part', 'Tokens', 'Share'], usage.categories.filter((c) => c.kind !== 'deferred' && c.tokens > 0).map((c) => [c.name, tokens(c.tokens), share(c.tokens)])),
  ]
  const files = byTokens(usage.memoryFiles)
  if (files.length > 0) parts.push('### Memory files', table(['File', 'Tokens'], files.map((file) => [file.path, tokens(file.tokens)])))
  const mcp = byTokens(usage.mcpTools.filter((tool) => tool.isLoaded !== false))
  if (mcp.length > 0) parts.push('### MCP tools', table(['Tool', 'Server', 'Tokens'], mcp.map((tool) => [tool.name, tool.serverName, tokens(tool.tokens)])))
  const skills = byTokens(usage.skills?.skillFrontmatter ?? [])
  if (skills.length > 0) parts.push('### Skills', table(['Skill', 'Source', 'Tokens'], skills.map((skill) => [skill.name, skill.source, tokens(skill.tokens)])))
  if (usage.isAutoCompactEnabled && usage.autoCompactThreshold) parts.push(`Compacts by itself at ${tokens(usage.autoCompactThreshold)} tokens.`)
  return parts.join('\n\n')
}

export function usageReport({ session, ...usage }: SDKControlGetUsageResponse): string {
  const parts = [
    `**$${session.total_cost_usd.toFixed(2)}** at API prices. ${session.total_lines_added} lines added, ${session.total_lines_removed} removed.`,
  ]
  const models = Object.entries(session.model_usage)
  if (models.length > 0) {
    parts.push(table(['Model', 'Input', 'Output', 'Cache read', 'Cache written', 'Cost'], models.map(([name, model]) => [
      name, tokens(model.inputTokens), tokens(model.outputTokens), tokens(model.cacheReadInputTokens), tokens(model.cacheCreationInputTokens), `$${model.costUSD.toFixed(2)}`,
    ])))
  }
  const limits = [...planLimits(usage.rate_limits).values()]
  if (limits.length > 0) {
    parts.push('### Plan limits', table(['Limit', 'Used', 'Resets'], limits.map((limit) => [limit.label, `${limit.usedPercent}%`, limit.resetsAt ? new Date(limit.resetsAt).toLocaleString() : ''])))
  }
  return parts.join('\n\n')
}
