import { describe, expect, it } from 'vitest'
import { assetPath, externalUrl, isInside, isOwnUrl } from './urls'

describe('isOwnUrl', () => {
  it('accepts only our scheme and host', () => {
    expect(isOwnUrl('app://hexarch/index.html')).toBe(true)
    expect(isOwnUrl('app://other/index.html')).toBe(false)
    expect(isOwnUrl('app://hexarch.evil.com/')).toBe(false)
    expect(isOwnUrl('https://hexarch/')).toBe(false)
    expect(isOwnUrl('about:blank')).toBe(false)
    expect(isOwnUrl('nonsense')).toBe(false)
  })

  it('accepts the dev server only when there is one', () => {
    expect(isOwnUrl('http://localhost:5173/x', 'http://localhost:5173')).toBe(true)
    expect(isOwnUrl('http://localhost:5174/x', 'http://localhost:5173')).toBe(false)
    expect(isOwnUrl('http://localhost:5173/x')).toBe(false)
  })
})

describe('externalUrl', () => {
  it('lets through http and https only', () => {
    expect(externalUrl('https://example.com/a?b')).toBe('https://example.com/a?b')
    expect(externalUrl('http://localhost:3000')).toBe('http://localhost:3000/')
    for (const bad of ['file:///etc/passwd', 'javascript:alert(1)', 'smb://host/share', 'x-apple.systempreferences:', '', 'example.com', null, 7]) {
      expect(externalUrl(bad)).toBeUndefined()
    }
  })
})

describe('assetPath', () => {
  const root = '/app/out/renderer'

  it('maps files below the root', () => {
    expect(assetPath(root, 'app://hexarch/')).toBe(`${root}/index.html`)
    expect(assetPath(root, 'app://hexarch/assets/a%20b.js?v=1#x')).toBe(`${root}/assets/a b.js`)
  })

  it('refuses everything that would leave it', () => {
    for (const path of ['..%2f..%2fetc/passwd', '%2e%2e%2f%2e%2e%2fmain/index.js', 'a/..%2f..%2f..%2fx', '..%5c..%5cx', 'a%00.js', '%E0%A4%A']) {
      expect(assetPath(root, `app://hexarch/${path}`), path).toBeUndefined()
    }
    expect(assetPath(root, 'app://elsewhere/index.html')).toBeUndefined()
    // The URL parser already folds plain dot segments back to the root.
    expect(assetPath(root, 'app://hexarch/../../main/index.js')).toBe(`${root}/main/index.js`)
  })
})

it('isInside is not fooled by a shared prefix', () => {
  expect(isInside('/data/demo', '/data/demo/x')).toBe(true)
  expect(isInside('/data/demo', '/data/demo-real/x')).toBe(false)
  expect(isInside('/data/demo', '/data/demo')).toBe(false)
  expect(isInside('/data/demo', '/data/demo/..x')).toBe(true)
})
