import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import { protocol, type Session } from 'electron'
import { APP_SCHEME, assetPath } from './urls'

/**
 * The renderer is served from app://hexarch rather than file://, which gives it a real, secure origin:
 * module workers, WebGPU, the microphone and persistent caches all depend on that.
 */
export function registerAppScheme(): void {
  protocol.registerSchemesAsPrivileged([
    { scheme: APP_SCHEME, privileges: { standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } },
  ])
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.webp': 'image/webp',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
}

export function contentSecurityPolicy(devUrl?: string): string {
  // Vite's dev server injects an inline script and talks to the page over a web socket.
  const devScript = devUrl ? " 'unsafe-inline'" : ''
  const devConnect = devUrl ? ` ${devUrl.replace(/^http/, 'ws')}` : ''
  return [
    "default-src 'none'",
    `script-src 'self' 'wasm-unsafe-eval'${devScript}`,
    "worker-src 'self' blob:",
    `connect-src 'self' https://huggingface.co https://*.huggingface.co https://*.hf.co${devConnect}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "media-src 'self' data: blob:",
    "font-src 'self' data:",
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'none'",
  ].join('; ')
}

const isolationHeaders = {
  'X-Content-Type-Options': 'nosniff',
  // Together these allow SharedArrayBuffer, which multi-threaded WASM needs.
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Embedder-Policy': 'require-corp',
}

export function serveRenderer(session: Session, root: string, log: (message: string) => void): void {
  const headers = { ...isolationHeaders, 'Content-Security-Policy': contentSecurityPolicy() }
  session.protocol.handle(APP_SCHEME, async (request) => {
    const file = request.method === 'GET' ? assetPath(root, request.url) : undefined
    if (!file) return new Response('Not found', { status: 404, headers })
    try {
      const body = await readFile(file)
      return new Response(new Uint8Array(body), { headers: { ...headers, 'Content-Type': MIME[extname(file)] ?? 'application/octet-stream' } })
    } catch {
      log(`No such asset: ${request.url}`)
      return new Response('Not found', { status: 404, headers })
    }
  })
}

/** The dev server sets no policy of its own. */
export function guardDevServer(session: Session, devUrl: string): void {
  session.webRequest.onHeadersReceived({ urls: [`${new URL(devUrl).origin}/*`] }, (details, done) => {
    done({ responseHeaders: { ...details.responseHeaders, ...isolationHeaders, 'Content-Security-Policy': contentSecurityPolicy(devUrl) } })
  })
}
