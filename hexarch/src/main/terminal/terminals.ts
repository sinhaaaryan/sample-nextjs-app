import { randomUUID } from 'node:crypto'
import type { IPty } from 'node-pty'
import * as pty from 'node-pty'

export interface TerminalCommand {
  file: string
  args: string[]
  env: Record<string, string>
  cwd: string
}

export interface TerminalEvents {
  data(terminalId: string, data: string): void
  exit(terminalId: string, exitCode: number): void
}

interface Terminal {
  pty: IPty
  buffer: string
  timer?: NodeJS.Timeout
  /** False until the window knows the id and can place the output. */
  attached: boolean
  exitCode?: number
}

const MAX_TERMINALS = 32
/** Chunks this close together go out as one message; a build log is thousands of tiny ones. */
const FLUSH_MS = 8
const KILL_AFTER_MS = 1500

export class Terminals {
  readonly #events: TerminalEvents
  readonly #terminals = new Map<string, Terminal>()
  /** Every process still alive, including those already closed for the window. */
  readonly #alive = new Set<IPty>()

  constructor(events: TerminalEvents) {
    this.#events = events
  }

  /** `gone` is called once no process is left, whoever ended it, which is later than the terminal's own closing. */
  open(command: TerminalCommand, cols: number, rows: number, gone?: () => void): string {
    if (this.#terminals.size >= MAX_TERMINALS) throw new Error('Too many terminals are open. Close one first.')
    const child = pty.spawn(command.file, command.args, {
      name: 'xterm-256color',
      cwd: command.cwd,
      cols,
      rows,
      env: { ...command.env, TERM: 'xterm-256color', COLORTERM: 'truecolor', TERM_PROGRAM: 'Hexarch' },
    })
    const id = randomUUID()
    const terminal: Terminal = { pty: child, buffer: '', attached: false }
    this.#terminals.set(id, terminal)
    this.#alive.add(child)
    child.onData((data) => {
      terminal.buffer += data
      this.#schedule(id, terminal)
    })
    child.onExit(({ exitCode }) => {
      this.#alive.delete(child)
      terminal.exitCode = exitCode
      this.#schedule(id, terminal)
      gone?.()
    })
    return id
  }

  /** The window has the id now; send what has piled up and everything after it. */
  attach(id: string): void {
    const terminal = this.#terminals.get(id)
    if (!terminal || terminal.attached) return
    terminal.attached = true
    this.#flush(id, terminal)
  }

  write(id: string, data: string): void {
    const terminal = this.#terminals.get(id)
    if (terminal && terminal.exitCode === undefined) terminal.pty.write(data)
  }

  resize(id: string, cols: number, rows: number): void {
    const terminal = this.#terminals.get(id)
    if (!terminal || terminal.exitCode !== undefined) return
    try {
      terminal.pty.resize(cols, rows)
    } catch {
      // The process has just exited and its exit event is on the way.
    }
  }

  close(id: string): void {
    const terminal = this.#terminals.get(id)
    if (!terminal) return
    clearTimeout(terminal.timer)
    this.#terminals.delete(id)
    if (terminal.exitCode === undefined) this.#kill(terminal.pty)
  }

  closeAll(): void {
    for (const id of [...this.#terminals.keys()]) this.close(id)
  }

  /** Closes everything and waits until no process is left. */
  async dispose(): Promise<void> {
    this.closeAll()
    const deadline = Date.now() + KILL_AFTER_MS + 500
    while (this.#alive.size > 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20))
  }

  #kill(child: IPty): void {
    signal(child, 'SIGHUP')
    setTimeout(() => {
      if (this.#alive.has(child)) signal(child, 'SIGKILL')
    }, KILL_AFTER_MS)
  }

  #schedule(id: string, terminal: Terminal): void {
    if (terminal.attached) terminal.timer ??= setTimeout(() => this.#flush(id, terminal), FLUSH_MS)
  }

  #flush(id: string, terminal: Terminal): void {
    terminal.timer = undefined
    if (this.#terminals.get(id) !== terminal) return
    const { buffer } = terminal
    terminal.buffer = ''
    if (buffer) this.#events.data(id, buffer)
    if (terminal.exitCode === undefined) return
    this.#terminals.delete(id)
    this.#events.exit(id, terminal.exitCode)
  }
}

function signal(child: IPty, name: 'SIGHUP' | 'SIGKILL'): void {
  try {
    child.kill(name)
  } catch {
    // Already gone.
  }
}
