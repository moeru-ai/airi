import type { Citation } from '@proj-airi/core-agent'

import { isWebUrl } from '@proj-airi/stage-shared'

/** One cited page of a reply. Several citations of the same page make one source. */
export interface CitationSource {
  /** The page, without tracking parameters. Two links to the same page have the same key. */
  key: string
  url: string
  title: string
  /** The host name without `www.`, for example `example.com`. */
  site: string
  /** The icon at the root of the site. A site without one shows `initial`. */
  favicon: string
  initial: string
}

/**
 * The key of a cited page. Search providers add parameters such as `utm_source` to the links that they cite, so the
 * key leaves out these parameters, the fragment, `www.`, and a slash at the end of the path.
 */
export function citationKey(url: string): string | undefined {
  if (!isWebUrl(url))
    return undefined
  const parsed = new URL(url)
  for (const name of [...parsed.searchParams.keys()]) {
    if (name.toLowerCase().startsWith('utm_'))
      parsed.searchParams.delete(name)
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./, '')
  const path = parsed.pathname.replace(/\/+$/, '')
  return `${host}${path}${parsed.search}`
}

/**
 * The sources of a reply, in the order of their first citation. Imported chat history is untrusted, so only a web page
 * becomes a source.
 */
export function citationSources(citations: readonly Citation[]): CitationSource[] {
  const sources = new Map<string, CitationSource>()
  for (const citation of citations) {
    const key = citationKey(citation.url)
    if (!key || sources.has(key))
      continue
    const { origin, hostname } = new URL(citation.url)
    const site = hostname.replace(/^www\./, '')
    sources.set(key, {
      key,
      url: citation.url,
      title: citation.title || site,
      site,
      favicon: `${origin}/favicon.ico`,
      initial: site.charAt(0).toUpperCase(),
    })
  }
  return [...sources.values()]
}

/** True when the text of a link only repeats where it goes, for example `example.com` or the full URL. */
function namesOnlyTheSite(text: string, source: CitationSource) {
  const value = text.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').replace(/\/+$/, '')
  return !value || value === source.site || value === source.key || value === source.title.toLowerCase()
}

/** Removes `(` at the end of the text before a link and `)` at the start of the text after it. */
function unwrapParentheses(link: Element) {
  const before = link.previousSibling
  const after = link.nextSibling
  if (before?.nodeType !== Node.TEXT_NODE || after?.nodeType !== Node.TEXT_NODE)
    return
  const opening = /[(（]\s*$/
  const closing = /^\s*[)）]/
  if (!opening.test(before.textContent ?? '') || !closing.test(after.textContent ?? ''))
    return
  before.textContent = (before.textContent ?? '').replace(opening, '')
  after.textContent = (after.textContent ?? '').replace(closing, '')
}

/**
 * Turns each link of `root` that goes to a cited page into a source pill: the icon of the site and a short label.
 *
 * Search providers cite a page with a link in the text, often in parentheses, for example `([example.com](url))`. The
 * pill takes the place of the link and its parentheses, so the source shows where the reply cites it.
 */
export function markCitationLinks(root: ParentNode, sources: readonly CitationSource[]) {
  if (!sources.length)
    return
  const byKey = new Map(sources.map(source => [source.key, source]))
  for (const link of root.querySelectorAll('a[href]')) {
    const key = citationKey(link.getAttribute('href') ?? '')
    const source = key ? byKey.get(key) : undefined
    if (!source)
      continue

    const label = namesOnlyTheSite(link.textContent ?? '', source) ? source.site : (link.textContent ?? '').trim()
    const document = link.ownerDocument
    const icon = document.createElement('span')
    icon.className = 'citation-pill__icon'
    icon.dataset.initial = source.initial
    const image = document.createElement('img')
    image.src = source.favicon
    image.alt = ''
    image.loading = 'lazy'
    image.referrerPolicy = 'no-referrer'
    icon.append(image)
    const text = document.createElement('span')
    text.className = 'citation-pill__label'
    text.textContent = label

    unwrapParentheses(link)
    link.replaceChildren(icon, text)
    link.className = 'citation-pill'
    link.setAttribute('title', source.title)
    link.setAttribute('target', '_blank')
    link.setAttribute('rel', 'noopener noreferrer')
  }
}
