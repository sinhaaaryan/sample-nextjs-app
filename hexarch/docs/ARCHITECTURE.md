# Architecture

Hexarch is an Electron app. The main process owns the agents and all state; the renderer draws it and
sends commands back.

```
renderer (sandboxed)                     main
┌──────────────────────────────┐         ┌──────────────────────────────────────────────┐
│ world/   three.js hex map    │         │ realm/    state, open loops, turns, handoffs │
│ hud/     React chrome        │ ──────► │   │                                          │
│ voice/   whisper + grammar   │ command │   ▼                                          │
│                              │ ◄────── │ engines/  claude │ codex │ sim               │
└──────────────────────────────┘  event  │ terminal/ the engines' own TUIs in a pty     │
          window.hexarch                 └──────────────────────────────────────────────┘
```

| Directory | Holds |
|---|---|
| `src/shared` | The contract: domain types, commands (validated with zod), the engine interface, hex math |
| `src/main/engines/<id>` | One adapter per coding agent, each implementing `EngineAdapter` |
| `src/main/realm` | The state machine. Knows nothing about any specific engine |
| `src/main/terminal`, `src/main/*.ts` | Window, menu, notifications, login-shell environment, IPC |
| `src/renderer/world` | The map. Takes a plain model in, reports clicks out |
| `src/renderer/hud` | Everything drawn over the map |
| `src/renderer/voice` | Push-to-talk, transcription, the spoken-command grammar, read-back |

## Rules that keep it together

1. **Input is commands.** Clicks, typing and voice all become a `RealmCommand`. A feature that only one of
   them can reach is a bug.
2. **Engines are interchangeable, not identical.** What they share is typed (`Stance`, `PendingRequest`,
   `Todo`, transcript items). What they don't is described by data (`ActionDescriptor`) that the HUD renders
   without knowing the engine. No `if (engine === 'claude')` outside `engines/`.
3. **A unit outlives its engine.** Identity, place, transcript and queue belong to the unit. Swapping engines
   ends one `EngineTenure` and starts another, with a brief written from the transcript.
4. **Loops are derived, then remembered.** The realm opens a loop when something needs the user and closes it
   when its cause is gone, whoever made it go away. Users never have to tidy a stale one.
