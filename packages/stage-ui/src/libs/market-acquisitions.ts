import { marketUserServiceListMarketAcquisitions } from '@proj-airi/cloud-client'
import { parseISO } from 'date-fns'
import { array, boolean, isoTimestamp, looseObject, object, optional, pipe, safeParse, string, unknown } from 'valibot'

/** Cloud allows up to 100 acquisitions on one page. */
const PAGE_SIZE = 100

const pageSchema = object({
  acquisitions: optional(array(unknown()), []),
  hasMore: optional(boolean(), false),
})

// Acquisitions are checked one by one, so one invalid item does not hide the others.
const acquisitionSchema = object({
  item: looseObject({ id: string(), kind: string() }),
  version: looseObject({ content: unknown() }),
  acquiredAt: pipe(string(), isoTimestamp()),
})

// `newAiriCard` normalizes the rest of the card. These members are the ones that it needs.
const characterContentSchema = looseObject({ card: looseObject({ name: string(), version: string() }) })

/**
 * A sort key of an RFC 3339 time that keeps the digits below a millisecond. Cloud sends nanoseconds, and a `Date`
 * keeps only milliseconds, so two acquisitions in one millisecond would compare equal.
 */
function timeKey(value: string) {
  const subMillisecond = /\.\d{3}(\d*)/.exec(value)?.[1] ?? ''
  return `${String(parseISO(value).getTime()).padStart(16, '0')}${subMillisecond.padEnd(6, '0')}`
}

export interface AcquiredCharacter {
  /** The market item ID. */
  itemId: string
  /** When the user last got the item. Getting it again moves this time. */
  acquiredAt: string
  /** The character card of the version that the user got. The caller normalizes it with `newAiriCard`. */
  card: { name: string, version: string } & Record<string, unknown>
}

export interface AcquiredCharactersPage {
  /** Characters that the user got after `since`, oldest first. */
  characters: AcquiredCharacter[]
  /** The newest acquisition time of any kind, or `undefined` when nothing is newer than `since`. */
  latestAcquiredAt?: string
}

/**
 * Lists the characters that the signed-in user got on the market after a time.
 *
 * Use when:
 * - The app delivers market characters into the card store of the account.
 *
 * Expects:
 * - `fetch` adds the access token of the account, for example `authedFetch`.
 * - `since` is the `latestAcquiredAt` of the last delivery, or empty for the first one.
 *
 * Returns:
 * - The characters newer than `since`, and the newest acquisition time. Cloud sorts acquisitions newest first, so the
 *   pages stop at the first acquisition that is not newer than `since`. Other kinds are left out for now.
 */
export async function fetchAcquiredCharactersSince(options: {
  cloudUrl: string
  fetch: typeof globalThis.fetch
  signal?: AbortSignal
  since: string
}): Promise<AcquiredCharactersPage> {
  const since = options.since ? timeKey(options.since) : undefined
  const characters: AcquiredCharacter[] = []
  let latestAcquiredAt: string | undefined

  for (let offset = 0; ; offset += PAGE_SIZE) {
    const { data } = await marketUserServiceListMarketAcquisitions({
      baseUrl: options.cloudUrl,
      fetch: options.fetch,
      signal: options.signal,
      query: { limit: PAGE_SIZE, offset },
      throwOnError: true,
    })
    const page = safeParse(pageSchema, data)
    if (!page.success)
      throw new Error('Cloud answered the acquisitions list in an unknown shape')

    for (const entry of page.output.acquisitions) {
      const acquisition = safeParse(acquisitionSchema, entry)
      if (!acquisition.success)
        continue
      const { item, version, acquiredAt } = acquisition.output
      if (since && timeKey(acquiredAt) <= since)
        return { characters: characters.reverse(), latestAcquiredAt }
      latestAcquiredAt ??= acquiredAt
      if (item.kind !== 'character')
        continue
      const content = safeParse(characterContentSchema, version.content)
      if (content.success)
        characters.push({ itemId: item.id, acquiredAt, card: content.output.card })
    }

    if (!page.output.hasMore)
      return { characters: characters.reverse(), latestAcquiredAt }
  }
}
