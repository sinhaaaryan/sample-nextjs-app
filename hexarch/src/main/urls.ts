import { isAbsolute, join, normalize, relative, sep } from 'node:path'

export const APP_SCHEME = 'app'
export const APP_ORIGIN = `${APP_SCHEME}://hexarch`

/** Whether a page or frame URL is our own renderer. `devUrl` is the Vite server while developing. */
export function isOwnUrl(url: string, devUrl?: string): boolean {
  const parsed = parse(url)
  if (!parsed) return false
  // URL.origin is "null" for custom schemes, so those are compared by parts.
  if (parsed.protocol === `${APP_SCHEME}:`) return `${parsed.protocol}//${parsed.host}` === APP_ORIGIN
  const dev = devUrl ? parse(devUrl) : undefined
  return dev !== undefined && parsed.origin === dev.origin
}

/** The normalised URL when it is safe to hand to the system browser. */
export function externalUrl(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 8192) return undefined
  const parsed = parse(input)
  return parsed && (parsed.protocol === 'https:' || parsed.protocol === 'http:') ? parsed.href : undefined
}

/** Maps an app:// URL to a file inside `root`, or undefined when it points anywhere else. */
export function assetPath(root: string, url: string): string | undefined {
  if (!isOwnUrl(url)) return undefined
  let pathname: string
  try {
    pathname = decodeURIComponent(new URL(url).pathname)
  } catch {
    return undefined
  }
  if (pathname.includes('\0') || pathname.includes('\\')) return undefined
  const file = normalize(join(root, pathname === '/' ? 'index.html' : pathname))
  return isInside(root, file) ? file : undefined
}

/** True for paths below `root`, not for `root` itself. */
export function isInside(root: string, path: string): boolean {
  const rel = relative(root, path)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)
}

function parse(url: string): URL | undefined {
  try {
    return new URL(url)
  } catch {
    return undefined
  }
}
