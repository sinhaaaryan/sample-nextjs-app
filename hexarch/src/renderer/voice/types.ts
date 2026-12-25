import type { RealmCommand } from '@shared/commands'
import type { RealmSnapshot } from '@shared/types'

export interface InterpretContext {
  snapshot: RealmSnapshot
  selectedUnitId?: string
  /** The loop currently presented to the user; "approve", "deny", "later" and "done" refer to it. */
  focusedLoopId?: string
}

/** Things that change what is on screen and nothing else. */
export type UiAction =
  | { kind: 'next-loop' }
  | { kind: 'previous-loop' }
  | { kind: 'select-unit'; unitId: string }
  | { kind: 'select-city'; cityId: string }
  | { kind: 'open'; panel: 'overview' | 'ledger' | 'settings' | 'diff' | 'terminal' | 'new-unit' | 'found-city' }
  | { kind: 'close-panel' }

export type Intent =
  /** `say` is the read-back: "Tell Ada: run the tests". */
  | { type: 'commands'; commands: RealmCommand[]; say: string }
  | { type: 'ui'; action: UiAction; say: string }
  /** A question about the realm, answered from the snapshot. */
  | { type: 'answer'; say: string }
  | { type: 'unclear'; heard: string; say: string }

export type VoicePhase =
  | 'unavailable' // no microphone or permission
  | 'idle'
  | 'loading' // fetching or warming up the speech model
  | 'listening'
  | 'transcribing'
  | 'confirming' // intent shown, sent after settings.voice.readBackMs unless cancelled

export interface VoiceState {
  phase: VoicePhase
  /** 0..1 while loading the model for the first time. */
  progress?: number
  /** 0..1 input level while listening. */
  level: number
  heard?: string
  intent?: Intent
  error?: string
  speaking: boolean
}

export interface VoiceController {
  getState(): VoiceState
  subscribe(listener: () => void): () => void
  /** Push-to-talk down / up. */
  press(): void
  release(): void
  /** Drops the recording or the pending intent and stops speaking. */
  cancel(): void
  /** Sends the pending intent now. */
  confirm(): void
  speak(text: string): void
  dispose(): void
}

export interface VoiceHost {
  context(): InterpretContext
  settings(): RealmSnapshot['settings']['voice']
  /** Carries out a confirmed intent. */
  perform(intent: Intent): void
}
