import type { CardFetchRequest } from './script'

import { errorMessageFrom } from '@moeru/std'

/** A card waits this long for a response. Then the card gets an error, so it never waits on a request without end. */
const FETCH_TIMEOUT_MS = 20_000

/** A card reads this much of a response. A script runs in a small runtime, and its state goes into the chat. */
const BODY_LIMIT_CHARS = 256 * 1024

/**
 * Sends the request of a card to the network and reads the response as the card gets it: the status, and the body as
 * JSON when the response is JSON, or as text. Only `http:` and `https:` go out. The page sends the request, so a server
 * that does not allow other sites gives the card an error.
 *
 * @example
 * await fetchForCard({ url: 'https://example.com/a.json', name: 'loaded' }, signal)
 * // => { value: { status: 200, ok: true, body: { a: 1 } } }
 */
export async function fetchForCard(request: CardFetchRequest, signal: AbortSignal): Promise<{ value: unknown } | { error: string }> {
  let url: URL
  try {
    url = new URL(request.url)
  }
  catch {
    return { error: 'The URL is not valid.' }
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:')
    return { error: 'Only http and https URLs can load.' }
  try {
    const response = await fetch(url, {
      method: request.method ?? 'GET',
      body: request.method === 'POST' ? request.body : undefined,
      headers: request.method === 'POST' && request.type ? { 'content-type': request.type } : undefined,
      credentials: 'omit',
      signal: AbortSignal.any([signal, AbortSignal.timeout(FETCH_TIMEOUT_MS)]),
    })
    const text = await response.text()
    const truncated = text.length > BODY_LIMIT_CHARS
    let body: unknown = truncated ? text.slice(0, BODY_LIMIT_CHARS) : text
    if (!truncated && response.headers.get('content-type')?.includes('json')) {
      try {
        body = JSON.parse(text)
      }
      catch {}
    }
    return { value: { status: response.status, ok: response.ok, body, ...(truncated ? { truncated: true } : {}) } }
  }
  catch (error) {
    return { error: errorMessageFrom(error) ?? 'The request failed.' }
  }
}
