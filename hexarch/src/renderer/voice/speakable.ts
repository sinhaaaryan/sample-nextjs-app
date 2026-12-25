const EXTENSIONS: Record<string, string> = {
  ts: 'T S', tsx: 'T S X', js: 'J S', jsx: 'J S X', mjs: 'M J S', py: 'pie', rs: 'R S', go: 'go', md: 'M D', json: 'Jason', yml: 'yaml', yaml: 'yaml', css: 'C S S', html: 'H T M L', sh: 'S H', toml: 'toml', sql: 'sequel',
}

const MAX = 600

/** Rewrites text meant for reading, such as an agent's reply, so that it makes sense when read aloud. */
export function speakable(text: string): string {
  const plain = text
    .replace(/^(```|~~~)[^\n]*\n[\s\S]*?(?:^\1\s*$|$(?![\s\S]))/gm, '\nSome code.\n')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    // Tables: the rule line goes, cells become a list.
    .replace(/^[ \t]*\|?(?:[ \t]*:?-{3,}:?[ \t]*\|)+[ \t]*:?-*:?[ \t]*$/gm, '')
    .replace(/^[ \t]*\|(.*)\|[ \t]*$/gm, (_, row: string) => `${row.split('|').map((cell) => cell.trim()).filter(Boolean).join(', ')}.`)
    .replace(/^[ \t]*(?:[-*_][ \t]*){3,}$/gm, '')
    .replace(/^[ \t]*#{1,6}\s+(.+?)[ \t]*#*$/gm, '$1.')
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?(.+)$/gm, (_, item: string) => (/[.!?:;,]$/.test(item) ? item : `${item}.`))
    .replace(/^[ \t]*>\s?/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, (_, alt: string) => alt || 'an image')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/https?:\/\/(?:www\.)?([^\s/)>\]]+)[^\s)>\]]*/g, (_, host: string) => `a link to ${host.replace(/[.,;:]+$/, '').replace(/\./g, ' dot ')}`)
    .replace(/(`+)([^`]+)\1/g, (_, __, code: string) => speakCode(code))
    .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, '$2')
    .replace(/(?<![\w*])\*(?=\S)([^*\n]*\S)\*(?![\w*])/g, '$1')
    .replace(/(?<!\w)_(?=\S)([^_\n]*\S)_(?!\w)/g, '$1')
    .replace(/~~(.+?)~~/g, '$1')
    .replace(/(?:~|\.{1,2})?\/?(?:[\w@.-]+\/)+[\w@.-]*\w(?::\d+(?::\d+)?)?/g, (path) => (/^\w+\/\w+$/.test(path) && !path.includes('.') ? path.replace('/', ' or ') : speakPath(path)))
    .replace(/\b[\w-]+\.(?:tsx?|jsx?|mjs|py|rs|go|md|json|ya?ml|css|html|sh|toml|sql)\b(?::\d+)?/g, speakPath)
    .replace(/\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/g, 'a commit')
    .replace(/\b[a-z][a-zA-Z0-9]*[A-Z][a-zA-Z0-9]*\b(?:\(\))?|\b\w+_\w+\b(?:\(\))?|\b\w+\(\)/g, speakCode)
    .replace(/\s*(?:->|=>|→)\s*/g, ' to ')
    .replace(/&&/g, ' and ')
    .replace(/[\p{Extended_Pictographic}\u{FE0F}\u{200D}✓✔✗✘•·]/gu, ' ')
    .replace(/[*_`#|<>{}[\]\\]+/g, ' ')
    .split(/\n+/).map((line) => line.trim()).filter((line) => /[\p{L}\p{N}]/u.test(line))
    .map((line) => (/[.!?:;,]$/.test(line) ? line : `${line}.`)).join(' ')
    .replace(/\s+([.,;:!?])/g, '$1')
    .replace(/([.!?])\1*\./g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
  return plain.length <= MAX ? plain : shorten(plain)
}

function speakPath(path: string): string {
  const [, bare = path, line] = /^(.*?)(?::(\d+)(?::\d+)?)?$/.exec(path)!
  const file = bare.split('/').filter(Boolean).at(-1) ?? bare
  const [, name = file, extension] = /^(.+)\.(\w+)$/.exec(file) ?? []
  return `${splitWords(name)}${extension ? ` dot ${EXTENSIONS[extension] ?? extension}` : ''}${line ? ` line ${line}` : ''}`
}

function speakCode(code: string): string {
  const text = code.trim()
  if (/^[\w@.~/-]+$/.test(text) && (text.includes('/') || /\.\w{1,4}$/.test(text))) return speakPath(text)
  if (text.length > 60) return 'some code'
  return splitWords(text.replace(/\(\)/g, '').replace(/&&/g, ' and ').replace(/(^|\s)--?(?=\w)/g, '$1').replace(/[:/]/g, ' '))
}

const splitWords = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').replace(/[_-]+/g, ' ').replace(/\.(?=\w)/g, ' dot ').replace(/\s+/g, ' ').trim()

function shorten(text: string): string {
  const cut = text.slice(0, MAX)
  const end = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '))
  return end > MAX / 2 ? cut.slice(0, end + 1) : `${cut.slice(0, cut.lastIndexOf(' '))}, and so on.`
}
