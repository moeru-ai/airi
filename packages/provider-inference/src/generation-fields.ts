import type { GenerationCapabilities, ProviderTranslator } from './types'

import { z } from 'zod'

import { generationProtocolOptions, resolveWebSearch, webSearchAvailable } from './generation'

/**
 * Config fields of a provider that can use more than one generation protocol and can have hosted search.
 * Every such provider shares them so the settings page shows one protocol selector and one search switch.
 */
export function generationConfigSchema<const TCapabilities extends GenerationCapabilities>(capabilities: TCapabilities) {
  const [first, ...rest] = capabilities.supportedProtocols
  return z.object({
    api: z.enum([first, ...rest] as [TCapabilities['supportedProtocols'][number], ...TCapabilities['supportedProtocols'][number][]]).default(capabilities.defaultProtocol),
    // Search is on by default. The model decides per turn whether it searches.
    webSearch: z.boolean().default(true),
  })
}

/** Adds the settings page labels to {@link generationConfigSchema}. The search switch is disabled where search cannot run. */
export function generationConfigFields<const TCapabilities extends GenerationCapabilities>(
  capabilities: TCapabilities,
  context: { t: ProviderTranslator, config?: { api?: string, baseUrl?: string } },
  defaultBaseURL: string,
) {
  const { t, config } = context
  const shape = generationConfigSchema(capabilities).shape
  return {
    api: shape.api.meta({
      type: 'select',
      options: generationProtocolOptions(capabilities),
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.description'),
    }),
    ...(capabilities.webSearch
      ? {
          webSearch: shape.webSearch.meta({
            type: 'boolean',
            labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.web-search.label'),
            descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.web-search.description'),
            disabled: !webSearchAvailable(capabilities, config, defaultBaseURL),
          }),
        }
      : {}),
  }
}

/** The provider options that select the saved protocol and its hosted search for one provider instance. */
export function generationProviderOptions<const TCapabilities extends GenerationCapabilities>(
  capabilities: TCapabilities,
  config: { api?: TCapabilities['supportedProtocols'][number], webSearch?: boolean },
) {
  return {
    protocol: config.api ?? capabilities.defaultProtocol,
    webSearch: (baseURL: string | URL) => resolveWebSearch(capabilities, config.webSearch, baseURL),
  }
}
