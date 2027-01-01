import { marketServiceGetMarketDefault } from '@proj-airi/cloud-client'
import { MarketCardSourceSchema } from '@proj-airi/server-sdk-shared/v2'
import { looseObject, object, safeParse, string } from 'valibot'

/** The longest wait for the cloud template. The bundled template stays in use when Cloud does not answer in time. */
const CLOUD_TEMPLATE_TIMEOUT_MS = 5000

const cloudTemplateSchema = object({
  locale: string(),
  detail: object({
    // The same rules as the market source that the card stores, so the account accepts the card.
    item: object({ id: MarketCardSourceSchema.entries.itemId }),
    latest: object({
      version: MarketCardSourceSchema.entries.version,
      // `newAiriCard` normalizes the rest of the card. These members are the ones that it needs.
      content: looseObject({ card: looseObject({ name: string(), version: string() }) }),
    }),
  }),
})

/** The base language of a language tag, for example `zh` of `zh-Hans`. */
function baseLanguage(locale: string) {
  return locale.split('-')[0]?.toLowerCase() ?? ''
}

/**
 * Tells whether a template in `served` speaks the language of the device. Cloud falls back from the exact language
 * to its base language, then to English. A Chinese device keeps its bundled Chinese template when only English answered.
 */
export function servesDeviceLanguage(served: string, device: string) {
  return served === device || served === baseLanguage(device)
}

/**
 * Fetches the character template that the market admin panel chose for a language.
 *
 * Use when:
 * - A device created its first character from the bundled template and is online.
 * - A device without characters creates one from a template.
 *
 * Expects:
 * - `locale` is a locale tag of `@proj-airi/i18n`, for example `zh-Hans`.
 *
 * Returns:
 * - The card, the market item and version it came from, and the language that answered, or `undefined` when Cloud has
 *   no template, is unreachable, or answers another shape. The caller must normalize the card with `newAiriCard`.
 */
export async function fetchCloudCharacterTemplate(cloudUrl: string, locale: string) {
  try {
    const { data } = await marketServiceGetMarketDefault({
      baseUrl: cloudUrl,
      path: { kind: 'character' },
      query: { locale },
      signal: AbortSignal.timeout(CLOUD_TEMPLATE_TIMEOUT_MS),
      throwOnError: true,
    })
    const parsed = safeParse(cloudTemplateSchema, data)
    if (!parsed.success)
      return undefined
    const { item, latest } = parsed.output.detail
    return { locale: parsed.output.locale, card: latest.content.card, source: { itemId: item.id, version: latest.version } }
  }
  catch {
    // A missing template answers 404, and an offline device cannot reach Cloud. Both keep the bundled template.
    return undefined
  }
}
