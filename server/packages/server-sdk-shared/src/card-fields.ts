import * as v from 'valibot'

/**
 * How a character card is split into the parts that devices synchronize separately. The client and the server
 * both write cards, so both use these functions. Each key is an RFC 6901 JSON Pointer to the part.
 */

/**
 * The containers that are split into their members. All other values are one
 * part each, so the settings of one module always change together.
 */
const SPLIT_CONTAINERS: readonly string[][] = [
  [],
  ['extensions'],
  ['extensions', 'airi'],
  ['extensions', 'airi', 'modules'],
]

function isSplitContainer(path: string[]) {
  return SPLIT_CONTAINERS.some(container => container.length === path.length && container.every((segment, index) => segment === path[index]))
}

function toPointer(path: string[]) {
  return path.map(segment => `/${segment.replaceAll('~', '~0').replaceAll('/', '~1')}`).join('')
}

function fromPointer(key: string) {
  return key.slice(1).split('/').map(segment => segment.replaceAll('~1', '/').replaceAll('~0', '~'))
}

/**
 * A key is valid when it names a member of a split container that is not
 * itself split. Keys come from other devices, so this is a trust boundary.
 */
function isFieldPath(path: string[]) {
  // `__proto__` as an assigned key replaces the prototype of the target object.
  return !path.includes('__proto__')
    && isSplitContainer(path.slice(0, -1))
    && !isSplitContainer(path)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * Splits a card into its parts.
 *
 * The first level of the card gives one part for each key. `extensions`,
 * `extensions.airi`, and `extensions.airi.modules` give one part for each of
 * their keys. Absent and `null` values give no part.
 *
 * @example
 * splitCardFields({ name: 'Luna', extensions: { airi: { modules: { speech: { provider: 'a' } }, agents: {} } } })
 * // => { '/name': 'Luna', '/extensions/airi/modules/speech': { provider: 'a' }, '/extensions/airi/agents': {} }
 */
export function splitCardFields(card: object): Record<string, unknown> {
  const fields: Record<string, unknown> = {}

  function collect(container: Record<string, unknown>, path: string[]) {
    for (const [name, value] of Object.entries(container)) {
      const memberPath = [...path, name]
      if (value === undefined || value === null)
        continue
      if (isSplitContainer(memberPath) && isRecord(value))
        collect(value, memberPath)
      else if (isFieldPath(memberPath))
        fields[toPointer(memberPath)] = value
    }
  }

  // The JSON round trip removes `undefined` members. The server stores JSON,
  // so a value with such a member never equals the value that comes back.
  collect(JSON.parse(JSON.stringify(card)), [])
  return fields
}

/**
 * Builds a card from its parts. The function ignores keys that {@link splitCardFields}
 * cannot produce.
 *
 * The result is not validated. The caller must normalize it before use.
 */
export function joinCardFields(fields: Record<string, unknown>): Record<string, unknown> {
  const card: Record<string, unknown> = {}

  for (const [key, value] of Object.entries(fields)) {
    const path = fromPointer(key)
    if (!key.startsWith('/') || !isFieldPath(path))
      continue

    let container = card
    for (const segment of path.slice(0, -1)) {
      const next = container[segment]
      if (isRecord(next)) {
        container = next
      }
      else {
        const created: Record<string, unknown> = {}
        container[segment] = created
        container = created
      }
    }
    container[path.at(-1)!] = value
  }

  return card
}

/**
 * The id of the card that the server writes when the user gets a market item and the account has no live card of it.
 * A device never uses it: a card from the market default character keeps its own id and carries the source.
 */
export function marketCardDocumentId(itemId: string) {
  return `market-${itemId}`
}

/** The card key that records where a character card came from on the market. */
export const MARKET_CARD_SOURCE_KEY = '/extensions/airi/market'

const MarketVersionSchema = v.pipe(v.number(), v.safeInteger(), v.minValue(1))

/**
 * Where a card came from on the market. The server writes it when the user gets an item, and sets `latestVersion`
 * when the author publishes a newer version than `version`. The user then chooses to update.
 */
export const MarketCardSourceSchema = v.object({
  itemId: v.pipe(v.string(), v.minLength(1), v.maxLength(64)),
  version: MarketVersionSchema,
  latestVersion: v.optional(MarketVersionSchema),
})

export type MarketCardSource = v.InferOutput<typeof MarketCardSourceSchema>
