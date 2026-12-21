import { describe, expect, it } from 'vitest'
import { decodeEntities, externalLinksNewTab } from './build-docs.mjs'

describe('docs HTML text extraction', () => {
  it('decodes each entity exactly once', () => {
    expect(decodeEntities('&amp;')).toBe('&')
    expect(decodeEntities('&lt;')).toBe('<')
    expect(decodeEntities('&quot;&#39;&nbsp;&gt;')).toBe('"\' >')
  })

  it('does not unescape text that was itself escaped', () => {
    // `&amp;lt;` is the author's literal `&lt;`, not a tag. Decoding `&amp;`
    // and then `&lt;` in separate passes would turn it into `<`.
    expect(decodeEntities('&amp;lt;')).toBe('&lt;')
    expect(decodeEntities('&amp;amp;')).toBe('&amp;')
  })
})

describe('external documentation links', () => {
  const anchor = (href) => ({
    type: 'element',
    tagName: 'a',
    properties: { href },
    children: [],
  })

  it('gives repository links a named target', () => {
    // A docs page is also framed by a dashboard, and GitHub refuses framing,
    // so an in-frame navigation would leave a blank page.
    const link = anchor('https://github.com/redhat-performance/configiq/blob/main/docs/api.md')
    externalLinksNewTab()({ children: [link] })
    expect(link.properties.target).toBe('_blank')
    expect(link.properties.rel).toEqual(['noopener', 'noreferrer'])
  })

  it('leaves site paths in the frame', () => {
    const link = anchor('/docs/settings')
    externalLinksNewTab()({ children: [link] })
    expect(link.properties.target).toBeUndefined()
    expect(link.properties.rel).toBeUndefined()
  })
})
