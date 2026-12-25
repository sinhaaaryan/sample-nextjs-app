import { z } from 'zod'
import type { Settings } from '@shared/types'

export const DEFAULT_SETTINGS: Settings = {
  defaultEngine: 'claude',
  defaultStance: 'ask',
  stallMinutes: 10,
  notifications: true,
  voice: { speakLoops: false, rate: 1, model: 'onnx-community/whisper-base.en', readBackMs: 1500 },
}

const path = z.string().max(4096).nullish()

const patchSchema = z.object({
  defaultEngine: z.enum(['claude', 'codex', 'sim']).optional(),
  defaultStance: z.enum(['plan', 'ask', 'edits', 'auto', 'full']).optional(),
  stallMinutes: z.number().min(0.1).max(1440).optional(),
  claudePath: path,
  codexPath: path,
  notifications: z.boolean().optional(),
  voice: z
    .object({
      speakLoops: z.boolean().optional(),
      voiceName: z.string().max(200).nullish(),
      rate: z.number().min(0.25).max(4).optional(),
      model: z.string().min(1).max(200).optional(),
      readBackMs: z.number().min(0).max(30_000).optional(),
    })
    .optional(),
})

/** The optional fields: naming one with nothing in it goes back to the default. */
const CLEARABLE = new Set(['claudePath', 'codexPath', 'voiceName'])

function merge<T extends object>(current: T, patch: Record<string, unknown>): T {
  const next = { ...current } as Record<string, unknown>
  for (const [key, value] of Object.entries(patch)) {
    if (CLEARABLE.has(key) && (value === undefined || value === null || value === '')) delete next[key]
    else if (value !== undefined) next[key] = value
  }
  return next as T
}

export function mergeSettings(current: Settings, patch: unknown): Settings {
  const parsed = patchSchema.safeParse(patch)
  if (!parsed.success) {
    const issue = parsed.error.issues[0]
    throw new Error(`That setting does not work: ${issue?.path.join('.')}: ${issue?.message}`)
  }
  const { voice, ...rest } = parsed.data
  return { ...merge(current, rest), voice: voice ? merge(current.voice, voice) : current.voice }
}

/** Stored settings from any earlier version, with unusable values replaced by defaults one at a time. */
export function restoreSettings(stored: unknown, defaults: Settings): Settings {
  let settings = defaults
  if (typeof stored !== 'object' || stored === null) return settings
  for (const [key, value] of Object.entries(stored)) {
    const parts = key === 'voice' && typeof value === 'object' && value !== null ? Object.entries(value).map(([k, v]) => ({ voice: { [k]: v } })) : [{ [key]: value }]
    for (const part of parts) {
      try {
        settings = mergeSettings(settings, part)
      } catch {
        // Keep the default for this one.
      }
    }
  }
  return settings
}
