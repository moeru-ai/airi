import { describe, expect, it } from 'vitest'

import { citationKey, citationSources } from './citations'

describe('citationKey', () => {
  it('gives two links to the same page the same key, without tracking parameters', () => {
    expect(citationKey('https://www.example.com/report/?utm_source=openai#top'))
      .toBe(citationKey('https://example.com/report'))
    expect(citationKey('https://example.com/report?id=2&utm_medium=chat')).toBe('example.com/report?id=2')
  })

  it('gives no key to a link that is not a web page', () => {
    expect(citationKey('javascript:alert(1)')).toBeUndefined()
    expect(citationKey('http://')).toBeUndefined()
  })
})

describe('citationSources', () => {
  it('keeps one source for each web page, in the order of the first citation', () => {
    // Imported chat history is untrusted, so the copy goes through structured clone as a restore does.
    const sources = citationSources(structuredClone([
      { url: 'https://www.example.com/report?utm_source=openai', title: 'Weather report', startIndex: 0, endIndex: 6 },
      { url: 'javascript:alert(1)', title: 'Unsafe source', startIndex: 0, endIndex: 6 },
      { url: 'https://example.org/a', title: '', startIndex: 7, endIndex: 9 },
      { url: 'https://example.com/report', title: 'Weather report again', startIndex: 10, endIndex: 16 },
    ]))

    expect(sources).toEqual([
      {
        key: 'example.com/report',
        url: 'https://www.example.com/report?utm_source=openai',
        title: 'Weather report',
        site: 'example.com',
        favicon: 'https://www.example.com/favicon.ico',
        initial: 'E',
      },
      {
        key: 'example.org/a',
        url: 'https://example.org/a',
        title: 'example.org',
        site: 'example.org',
        favicon: 'https://example.org/favicon.ico',
        initial: 'E',
      },
    ])
  })
})
