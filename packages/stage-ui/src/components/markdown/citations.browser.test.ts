import { describe, expect, it } from 'vitest'

import { citationSources, markCitationLinks } from './citations'

function mark(html: string) {
  const template = document.createElement('template')
  template.innerHTML = html
  markCitationLinks(template.content, citationSources([
    { url: 'https://www.example.com/report?utm_source=openai', title: 'Weather report', startIndex: 0, endIndex: 1 },
  ]))
  return template.content
}

describe('markCitationLinks', () => {
  it('turns a cited link in parentheses into a pill with the site name', () => {
    const root = mark('<p>Rain today. (<a href="https://example.com/report?utm_source=openai">example.com</a>) More.</p>')
    const pill = root.querySelector('a')!

    expect(root.querySelector('p')!.textContent).toBe('Rain today. example.com More.')
    expect(pill.className).toBe('citation-pill')
    expect(pill.getAttribute('title')).toBe('Weather report')
    expect(pill.getAttribute('rel')).toBe('noopener noreferrer')
    expect(pill.querySelector('img')!.getAttribute('src')).toBe('https://www.example.com/favicon.ico')
    expect(pill.querySelector('.citation-pill__label')!.textContent).toBe('example.com')
  })

  it('keeps the words of a link that says more than the site, and leaves other links alone', () => {
    const root = mark('<p>See <a href="https://example.com/report">the full report</a> and <a href="https://example.org/">this</a>.</p>')
    const [cited, other] = root.querySelectorAll('a')

    expect(cited.querySelector('.citation-pill__label')!.textContent).toBe('the full report')
    expect(other.className).toBe('')
    expect(other.textContent).toBe('this')
  })

  it('keeps link words that repeat the title of the page', () => {
    const root = mark('<p>Read <a href="https://example.com/report">Weather report</a>.</p>')

    expect(root.querySelector('.citation-pill__label')!.textContent).toBe('Weather report')
  })
})
