import type { ModelCatalog } from '@xsai/model'

import { models } from '@xsai/model'
import { z } from 'zod'

import { anthropicCompatibleProtocols } from '../../../generation'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { defineProvider } from '../../registry'
import { anthropicReasoning, createAnthropic } from '../anthropic'

const configSchema = z.object({
  apiKey: z
    .string('API Key')
    .optional(),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('https://api.anthropic.com/v1/'),
})

type Config = z.input<typeof configSchema>

/** A proxy can serve only `/v1/messages`. */
const modelListOptional = true

/** The window of the app is a browser, and the Anthropic API serves a browser only with this header. */
const BROWSER_ACCESS_HEADERS = Object.freeze({ 'anthropic-dangerous-direct-browser-access': 'true' })

/**
 * The endpoint lists its own models. The Anthropic API reads the key from `x-api-key` and the version from
 * `anthropic-version` on `/v1/models`, as the Messages adapter sends them on `/v1/messages`.
 * https://platform.claude.com/docs/en/api/models/list
 */
function modelCatalogOf(config: Config): ModelCatalog {
  return models({
    apiKey: config.apiKey,
    baseURL: config.baseUrl ?? 'https://api.anthropic.com/v1/',
    headers: {
      ...BROWSER_ACCESS_HEADERS,
      'anthropic-version': '2023-06-01',
      ...(config.apiKey ? { 'x-api-key': config.apiKey } : {}),
    },
  })
}

export const providerAnthropicCompatible = defineProvider<Config, 'anthropic-compatible'>({
  id: 'anthropic-compatible',
  order: 6,
  name: 'Anthropic Compatible',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.anthropic-compatible.title'),
  description: 'Anthropic-compatible chat APIs with API key authentication.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.anthropic-compatible.description'),
  tasks: ['chat'],
  capabilities: { chat: { generation: anthropicCompatibleProtocols, reasoning: anthropicReasoning } },
  icon: 'i-lobe-icons:claude',

  createProviderConfig: ({ t }) => configSchema.extend({
    apiKey: configSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: configSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return {
      ...createAnthropic({ ...config, api: anthropicCompatibleProtocols.defaultProtocol }),
      model: () => modelCatalogOf(config),
    }
  },

  modelListOptional,
  // A keyless endpoint, for example a local proxy, needs only a base URL.
  validationRequiredWhen(config) {
    return !!config.baseUrl?.trim()
  },
  validators: {
    ...createOpenAICompatibleValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ModelList, ProviderValidationCheck.ChatCompletions],
      additionalHeaders: BROWSER_ACCESS_HEADERS,
      skipApiKeyCheck: true,
      modelListOptional,
    }),
  },
})
