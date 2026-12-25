export interface DiffLine {
  kind: 'add' | 'del' | 'same' | 'hunk'
  text: string
  /** Line numbers in the old and new file. */
  old?: number
  new?: number
}

export function parsePatch(patch: string): DiffLine[] {
  const lines: DiffLine[] = []
  let oldLine = 1
  let newLine = 1
  let inHunk = false
  const raw = patch.replace(/\r?\n$/, '').split(/\r?\n/)
  for (const line of raw) {
    const header = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (header) {
      oldLine = Number(header[1])
      newLine = Number(header[2])
      inHunk = true
      lines.push({ kind: 'hunk', text: header[3]!.trim() })
    } else if (!inHunk && /^(---|\+\+\+|diff |index )/.test(line)) {
      continue
    } else if (line.startsWith('+')) {
      lines.push({ kind: 'add', text: line.slice(1), new: newLine++ })
    } else if (line.startsWith('-')) {
      lines.push({ kind: 'del', text: line.slice(1), old: oldLine++ })
    } else if (line.startsWith('\\')) {
      continue // "\ No newline at end of file"
    } else {
      lines.push({ kind: 'same', text: line.slice(1), old: oldLine++, new: newLine++ })
    }
  }
  return lines
}
