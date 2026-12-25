# Hexarch

A Mac app for running many coding agents from a strategy-game map. Projects are cities, agents are units,
and the turn does not end while a unit still needs you.

Units run on **Claude Code** or **Codex**, and you can switch any unit from one to the other in the middle
of its work.

## Why a turn button

With many agents, the hard part is remembering which one is waiting for an answer, which one finished an hour
ago and which one stopped halfway. Hexarch turns each of those into an **open loop**:

| | Kinds of loop | |
|---|---|---|
| **Blocking** | permission, question, plan, form | The agent is stopped until you answer |
| **Needs attention** | error, reply, stopped early, report, went quiet | Nothing moves on until you look |
| **Housekeeping** | uncommitted changes | Does not hold up the turn |

The turn button always names the most pressing one. Press it, answer, and it takes you to the next. It says
**End turn** only when nothing is left. Loops close by themselves once their cause is gone, for example when
you answered in the terminal instead. You can snooze a loop until later or until next turn.

## Run it

You need macOS, Node 22.12 or newer, and [Claude Code](https://code.claude.com) or
[Codex](https://developers.openai.com/codex/cli), installed and signed in. Hexarch uses their logins.

```bash
cd hexarch
npm install
npm run demo       # simulated agents, touches nothing on your disk
npm run dev        # your real agents
npm run dist:mac   # builds the .dmg into dist/
```

The build is not signed. On first launch, allow it under System Settings → Privacy & Security.

## Use it

**Mouse.** Click a unit to select it, right-click a hex for what can be done there, drag to pan, scroll to zoom.

**Keyboard**

| | |
|---|---|
| `Space` (hold) | Talk |
| `Enter` / `Tab` | Go to the next loop |
| `1`–`9` | Pick an answer on the card |
| `R` / `S` / `D` / `C` | Reply, snooze, see changes, open the conversation |
| `U` | New unit |
| `/` | Type an order |
| `⌘K` | Every command |
| `Shift+Enter` | End turn |
| `?` | All shortcuts |

**Voice.** Hold `Space` and speak. The same sentences work typed.

- “Ada, run the tests”
- “Send a new agent to web to fix the login bug”
- “Approve”, “No, use the existing helper”, “Option two”, “Later”
- “Switch Ada to Codex and carry on”
- “What needs me?”, “End turn”

Speech is recognised on your Mac with Whisper; audio never leaves it. The first use downloads the model
(about 140 MB) from Hugging Face. Orders are shown for a moment before they are sent, and `Esc` cancels.
Voice can only allow something once. “Always allow” needs a click or a key.

**Everything else the agents can do.** Models, effort, permission mode, plans, subagents, images, MCP servers,
slash commands, compact, fork, rewind, review and worktrees are on the unit's panel. For anything that isn't,
**Terminal** opens the same session in the agent's own interface.

## Switching engines

A unit keeps its name, place, transcript, tasks and queued orders. Its new engine gets a written handoff: what
you asked for in your own words, files changed, commands and their results, the plan, open tasks and git state.
Switching back resumes the engine's earlier session and tells it what happened in between.

## Good to know

- **Adding a project trusts it.** Its Claude Code or Codex settings, hooks and MCP servers can run commands.
- **Costs are estimates** at API prices, not what your subscription is charged.
- **“Always allow” in Codex** covers all projects, because Codex stores those rules globally.
- **“Edits” mode in Codex** also runs commands without asking, inside its sandbox.
- **Quitting keeps everything.** Units that were waiting for an answer come back as loops that say so.

## Develop

```bash
npm test            # unit tests
npm run typecheck
npm run e2e         # builds, then drives the real app
CODEX_BIN=/path/to/codex npm test   # also runs the adapter against a real Codex with a scripted model
```

[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) explains how the parts fit. To add an engine, implement
`EngineAdapter` in `src/main/engines/<id>` and list it in `src/main/engines/index.ts`.
