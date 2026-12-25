import { memo } from 'react'
import ReactMarkdown, { type Components } from 'react-markdown'
import remarkGfm from 'remark-gfm'
import { safeHref, splitBlocks } from '../lib/markdown'
import './markdown.css'

/**
 * What agents write is untrusted: no raw HTML (react-markdown drops it), links only open in the
 * browser after a click, and images are never fetched.
 */
const components: Components = {
  a({ href, children }) {
    const url = safeHref(href)
    if (!url) return <span title={href}>{children}</span>
    return (
      <a href={url} title={url} onClick={(e) => { e.preventDefault(); void window.hexarch.openExternal(url) }} onAuxClick={(e) => e.preventDefault()}>
        {children}
      </a>
    )
  },
  img({ src, alt }) {
    const url = safeHref(typeof src === 'string' ? src : undefined)
    return url ? (
      <button type="button" className="link" onClick={() => void window.hexarch.openExternal(url)}>Image: {alt || url}</button>
    ) : (
      <span className="faint">[image: {alt}]</span>
    )
  },
  table: ({ children }) => <div className="md-table"><table>{children}</table></div>,
  input: ({ checked }) => <input type="checkbox" checked={!!checked} readOnly disabled />,
}

const plugins = [remarkGfm]

const Block = memo(function Block({ text }: { text: string }) {
  return <ReactMarkdown remarkPlugins={plugins} components={components}>{text}</ReactMarkdown>
})

export const Markdown = memo(function Markdown({ text, streaming }: { text: string; streaming?: boolean }) {
  return (
    <div className="md selectable">
      {streaming ? splitBlocks(text).map((block, i) => <Block key={i} text={block} />) : <Block text={text} />}
    </div>
  )
})
