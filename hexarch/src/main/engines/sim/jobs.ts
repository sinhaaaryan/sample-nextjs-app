/**
 * The demo's projects and the work the simulated agents do in them. Each edit really applies to the
 * files below, so diffs, git state and commits in the demo are genuine.
 */

export interface Job {
  id: string
  /** Matched against the order. */
  words: string
  read: string
  search: { query: string; hits: string }
  thought: string
  edit: { file: string; find: string; replace: string }
  test: { command: string; output: string }
  summary: string
}

export interface DemoCity {
  dir: string
  name: string
  files: Record<string, string>
  jobs: Job[]
}

export const demoCities: DemoCity[] = [
  {
    dir: 'lantern-api',
    name: 'Lantern',
    files: {
      'README.md': '# lantern-api\n\nCheckout and orders for the Lantern shop.\n\n    npm test\n',
      'package.json': '{\n  "name": "lantern-api",\n  "type": "module",\n  "scripts": { "test": "vitest run" }\n}\n',
      'src/checkout.ts': `import { priceOf } from './prices'

export interface Line {
  sku: string
  quantity: number
}

export function total(lines: Line[], discount = 0): number {
  let sum = 0
  for (const line of lines) {
    sum += priceOf(line.sku) * line.quantity
  }
  return sum - sum * discount
}
`,
      'src/prices.ts': `const prices: Record<string, number> = { lamp: 49.9, shade: 19.95, bulb: 4.5 }

export function priceOf(sku: string): number {
  return prices[sku]
}
`,
      'src/session.ts': `export interface Session {
  userId: string
  createdAt: number
}

const MAX_AGE = 1000 * 60 * 60 * 24
const MAX_SKEW = 1000 * 30

export function isValid(session: Session): boolean {
  return Date.now() - session.createdAt < MAX_AGE
}
`,
    },
    jobs: [
      {
        id: 'rounding',
        words: 'checkout total rounding cents discount price money',
        read: 'src/checkout.ts',
        search: { query: 'total\\(', hits: 'src/checkout.ts:8:export function total(lines: Line[], discount = 0): number {\nsrc/orders.ts:21:  const due = total(order.lines, order.discount)' },
        thought: 'The sum is kept in floating point euros, so 3 × 19.95 with a 10% discount comes out as 53.864999999999995. Rounding once at the end, to whole cents, is enough: line prices are exact.',
        edit: { file: 'src/checkout.ts', find: '  return sum - sum * discount\n', replace: '  return Math.round((sum - sum * discount) * 100) / 100\n' },
        test: { command: 'npm test -- checkout', output: ' ✓ src/checkout.test.ts (6 tests) 14ms\n\n Test Files  1 passed (1)\n      Tests  6 passed (6)\n' },
        summary: 'Totals are now rounded to whole cents, once, after the discount.\n\n- `src/checkout.ts`: round the final amount instead of returning the raw float\n- All 6 checkout tests pass, including the 53.87 case that was off by half a cent',
      },
      {
        id: 'unknown-sku',
        words: 'unknown sku price missing undefined nan crash validation',
        read: 'src/prices.ts',
        search: { query: 'priceOf', hits: "src/checkout.ts:1:import { priceOf } from './prices'\nsrc/checkout.ts:11:    sum += priceOf(line.sku) * line.quantity" },
        thought: 'priceOf returns undefined for a SKU that is not listed, and the total silently becomes NaN. Failing here, with the SKU in the message, is the earliest point that knows what went wrong.',
        edit: { file: 'src/prices.ts', find: '  return prices[sku]\n', replace: '  const price = prices[sku]\n  if (price === undefined) throw new Error(`Unknown SKU: ${sku}`)\n  return price\n' },
        test: { command: 'npm test', output: ' ✓ src/checkout.test.ts (6 tests) 12ms\n ✓ src/prices.test.ts (3 tests) 4ms\n\n Test Files  2 passed (2)\n      Tests  9 passed (9)\n' },
        summary: 'An unknown SKU now fails with `Unknown SKU: …` instead of turning the total into `NaN`.\n\nI kept the check in `priceOf`, so every caller gets it.',
      },
      {
        id: 'session',
        words: 'session expiry login auth token clock age security',
        read: 'src/session.ts',
        search: { query: 'isValid\\(', hits: 'src/middleware.ts:14:  if (!session || !isValid(session)) return unauthorized()' },
        thought: 'A session dated in the future gives a negative age, which is smaller than MAX_AGE, so it never expires. Clock skew of a few seconds between hosts is normal and should stay allowed.',
        edit: { file: 'src/session.ts', find: '  return Date.now() - session.createdAt < MAX_AGE\n', replace: '  const age = Date.now() - session.createdAt\n  return age > -MAX_SKEW && age < MAX_AGE\n' },
        test: { command: 'npm test -- session', output: ' ✓ src/session.test.ts (5 tests) 7ms\n\n Test Files  1 passed (1)\n      Tests  5 passed (5)\n' },
        summary: 'Sessions dated in the future are rejected now; they used to stay valid until that date plus a day.',
      },
    ],
  },
  {
    dir: 'tidewater',
    name: 'Tidewater',
    files: {
      'README.md': '# tidewater\n\nHourly tide readings, cleaned and rolled up.\n\n    pytest\n',
      'pyproject.toml': '[project]\nname = "tidewater"\nversion = "0.4.0"\nrequires-python = ">=3.12"\n',
      'tidewater/load.py': `import csv
from pathlib import Path


def load(path: Path) -> list[dict]:
    rows = []
    for row in csv.DictReader(open(path)):
        rows.append({"station": row["station"], "level": float(row["level"])})
    return rows
`,
      'tidewater/rollup.py': `from collections import defaultdict
from statistics import median


def mean_by_station(rows: list[dict]) -> dict[str, float]:
    levels = defaultdict(list)
    for row in rows:
        levels[row["station"]].append(row["level"])
    return {station: sum(v) / len(v) for station, v in levels.items()}
`,
    },
    jobs: [
      {
        id: 'stream',
        words: 'load memory stream large csv file slow performance import',
        read: 'tidewater/load.py',
        search: { query: 'load\\(', hits: 'tidewater/load.py:5:def load(path: Path) -> list[dict]:\ntidewater/cli.py:18:    rows = load(args.path)' },
        thought: 'The file handle is never closed, and every row is held in memory although the rollup only walks them once. Closing the file is the safe first step; making it a generator changes the return type, which the CLI relies on for len().',
        edit: { file: 'tidewater/load.py', find: '    rows = []\n    for row in csv.DictReader(open(path)):\n        rows.append({"station": row["station"], "level": float(row["level"])})\n    return rows\n', replace: '    with path.open(newline="") as file:\n        return [\n            {"station": row["station"], "level": float(row["level"])}\n            for row in csv.DictReader(file)\n        ]\n' },
        test: { command: 'pytest -q', output: '...........                                                              [100%]\n11 passed in 0.31s\n' },
        summary: '`load` closes its file now, and reads it with `newline=""` so quoted line breaks survive.\n\nI left the return type alone: `cli.py` prints the row count with `len()`.',
      },
      {
        id: 'median',
        words: 'rollup mean median outlier sensor spike average station',
        read: 'tidewater/rollup.py',
        search: { query: 'mean_by_station', hits: 'tidewater/rollup.py:4:def mean_by_station(rows: list[dict]) -> dict[str, float]:\ntidewater/cli.py:19:    for station, level in mean_by_station(rows).items():' },
        thought: 'One stuck sensor reports 99.9 and drags the whole station up. A median next to the mean lets the report show both without changing what existing dashboards read.',
        edit: { file: 'tidewater/rollup.py', find: 'def mean_by_station(rows: list[dict]) -> dict[str, float]:\n', replace: 'def median_by_station(rows: list[dict]) -> dict[str, float]:\n    levels = defaultdict(list)\n    for row in rows:\n        levels[row["station"]].append(row["level"])\n    return {station: median(v) for station, v in levels.items()}\n\n\ndef mean_by_station(rows: list[dict]) -> dict[str, float]:\n' },
        test: { command: 'pytest -q tests/test_rollup.py', output: '.....                                                                    [100%]\n5 passed in 0.08s\n' },
        summary: 'Added `median_by_station`, which a single stuck sensor cannot pull off course. `mean_by_station` is unchanged.',
      },
    ],
  },
  {
    dir: 'fieldnotes',
    name: 'Fieldnotes',
    files: {
      'README.md': '# fieldnotes\n\nA small notes CLI. One Markdown file per day.\n\n    go test ./...\n',
      'go.mod': 'module example.com/fieldnotes\n\ngo 1.24\n',
      'main.go': `package main

import (
	"fmt"
	"os"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Println("usage: fieldnotes <text>")
		return
	}
	if err := add(os.Args[1]); err != nil {
		panic(err)
	}
}
`,
      'store.go': `package main

import (
	"os"
	"time"
)

func add(text string) error {
	name := time.Now().Format("2006-01-02") + ".md"
	return os.WriteFile(name, []byte(text+"\\n"), 0o644)
}
`,
    },
    jobs: [
      {
        id: 'append',
        words: 'append overwrite lost notes data store write bug second',
        read: 'store.go',
        search: { query: 'WriteFile', hits: 'store.go:10:\treturn os.WriteFile(name, []byte(text+"\\n"), 0o644)' },
        thought: 'WriteFile truncates, so the second note of a day replaces the first. Opening with O_APPEND fixes that, and it also stays correct when two terminals write at the same time.',
        edit: { file: 'store.go', find: '\treturn os.WriteFile(name, []byte(text+"\\n"), 0o644)\n', replace: '\tfile, err := os.OpenFile(name, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o644)\n\tif err != nil {\n\t\treturn err\n\t}\n\tdefer file.Close()\n\t_, err = file.WriteString(text + "\\n")\n\treturn err\n' },
        test: { command: 'go test ./...', output: 'ok  \texample.com/fieldnotes\t0.212s\n' },
        summary: 'A second note on the same day no longer replaces the first. `add` opens the file for appending instead of rewriting it.',
      },
      {
        id: 'exit-code',
        words: 'usage exit code panic error message cli stderr script',
        read: 'main.go',
        search: { query: 'panic\\(|os\\.Exit', hits: 'main.go:14:\t\tpanic(err)' },
        thought: 'A stack trace is the wrong answer to a read-only directory. Errors belong on stderr with exit status 1, so scripts can tell.',
        edit: { file: 'main.go', find: '\t\tpanic(err)\n', replace: '\t\tfmt.Fprintln(os.Stderr, "fieldnotes:", err)\n\t\tos.Exit(1)\n' },
        test: { command: 'go vet ./... && go test ./...', output: 'ok  \texample.com/fieldnotes\t0.198s\n' },
        summary: 'Failures print one line to stderr and exit with status 1 instead of panicking.',
      },
    ],
  },
]

/** For directories the demo did not create, where nothing is written either. */
export const genericJob: Job = {
  id: 'generic',
  words: '',
  read: 'src/config.ts',
  search: { query: 'timeout', hits: 'src/config.ts:4:  timeoutMs: 5000,\nsrc/client.ts:31:  signal: AbortSignal.timeout(config.timeoutMs),' },
  thought: 'The timeout is a constant, so nobody can raise it on a slow connection without a rebuild. Reading it from the environment, with the present value as the default, changes nothing for everyone else.',
  edit: { file: 'src/config.ts', find: '  timeoutMs: 5000,\n', replace: '  timeoutMs: Number(process.env.TIMEOUT_MS ?? 5000),\n' },
  test: { command: 'npm test', output: ' Test Files  4 passed (4)\n      Tests  23 passed (23)\n' },
  summary: 'The request timeout can be set with `TIMEOUT_MS` now. The default stays at 5 seconds.',
}
