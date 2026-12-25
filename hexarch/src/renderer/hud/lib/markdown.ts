/**
 * Splits markdown at blank lines outside code fences. While a message streams, only its last block
 * changes, so the finished ones need no parsing again.
 */
export function splitBlocks(text: string): string[] {
  const blocks: string[] = []
  let current: string[] = []
  let fence: string | null = null
  for (const line of text.split('\n')) {
    const afterBlank = current.length > 0 && current.at(-1)!.trim() === ''
    // Indented lines and further list items still belong to the list above.
    if (!fence && afterBlank && line.trim() !== '' && !/^(\s|[-*+] |\d+[.)] )/.test(line)) {
      blocks.push(current.join('\n'))
      current = []
    }
    const mark = /^\s*(`{3,}|~{3,})/.exec(line)?.[1]
    if (mark && !fence) fence = mark
    else if (mark && fence && mark[0] === fence[0] && mark.length >= fence.length) fence = null
    current.push(line)
  }
  if (current.length) blocks.push(current.join('\n'))
  return blocks
}

/** Only web links leave the app. */
export function safeHref(href: string | undefined): string | undefined {
  return href && /^https?:\/\//i.test(href) ? href : undefined
}
