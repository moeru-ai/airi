import { looseObject, number, object, parse, string } from 'valibot'

/** The longest wait for the starter template. The bundled template stays in use when the server does not answer in time. */
const STARTER_TEMPLATE_TIMEOUT_MS = 5000

const starterTemplateSchema = object({
  id: string(),
  revision: number(),
  // `newAiriCard` normalizes the rest of the card. These members are the ones that it needs.
  card: looseObject({ name: string(), version: string() }),
})

/**
 * Fetches the template of the first character of a device from the server.
 *
 * Use when:
 * - A device created its first character from the bundled template and can
 *   replace it with the server version while the user has not edited it.
 *
 * Expects:
 * - `language` is a locale tag of `@proj-airi/i18n`, for example `zh-Hans`.
 *   The server answers in English for a language that it does not have.
 *
 * Returns:
 * - The card of the template. The caller must normalize it with `newAiriCard`.
 */
export async function fetchStarterTemplate(serverUrl: string, language: string) {
  const url = new URL('/api/v1/character-templates/starter', serverUrl)
  url.searchParams.set('language', language)
  const response = await fetch(url, { signal: AbortSignal.timeout(STARTER_TEMPLATE_TIMEOUT_MS) })
  if (!response.ok)
    throw new Error(`The starter template request failed with status ${response.status}`)

  return parse(starterTemplateSchema, await response.json()).card
}
