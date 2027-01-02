import type { ChatReasoningCapability } from '../../../types'

import openrouterData from '@xsai-ext/providers-data/openrouter'

import { z } from 'zod'

import { openRouterProtocols } from '../../../generation'
import { generationConfigFields, generationConfigSchema, generationProviderOptions } from '../../../generation-fields'
import { listModelCatalog } from '../../../model-catalog'
import { catalogReasoning, REASONING_SWITCH } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

export const OPENROUTER_ATTRIBUTION_HEADERS: Record<string, string> = {
  'HTTP-Referer': 'https://airi.moeru.ai/',
  'X-OpenRouter-Title': 'Project AIRI',
}

const defaultBaseURL = 'https://openrouter.ai/api/v1/'

const openRouterConfigSchema = generationConfigSchema(openRouterProtocols).extend({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(defaultBaseURL),
})

type OpenRouterConfig = z.input<typeof openRouterConfigSchema>

const reasoning: ChatReasoningCapability = { of: catalogReasoning(openrouterData, { unlisted: REASONING_SWITCH }) }

export const providerOpenRouterAI = defineProvider<OpenRouterConfig, 'openrouter-ai'>({
  id: 'openrouter-ai',
  order: 0,
  name: 'OpenRouter',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.openrouter.title'),
  description: 'openrouter.ai',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.openrouter.description'),
  tasks: ['chat'],
  capabilities: { chat: { generation: openRouterProtocols, reasoning } },
  icon: 'i-lobe-icons:openrouter',

  createProviderConfig: ({ t, config }) => openRouterConfigSchema.extend({
    ...generationConfigFields(openRouterProtocols, { t, config }, defaultBaseURL),
    apiKey: openRouterConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: openRouterConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createCatalogProvider(openrouterData, {
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      headers: OPENROUTER_ATTRIBUTION_HEADERS,
      ...generationProviderOptions(openRouterProtocols, config),
      reasoning,
    })
  },

  extraMethods: {
    listModelCatalog: config => listModelCatalog(
      { apiKey: config.apiKey, baseURL: config.baseUrl ?? defaultBaseURL, headers: OPENROUTER_ATTRIBUTION_HEADERS },
      { provider: openrouterData, providerId: 'openrouter-ai', baseURL: 'https://openrouter.ai/api/v1/' },
    ),
  },

  validationRequiredWhen(config) {
    return !!config.apiKey?.trim()
  },
  validators: {
    ...createOpenAICompatibleValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ModelList, ProviderValidationCheck.ChatCompletions],
      additionalHeaders: OPENROUTER_ATTRIBUTION_HEADERS,
    }),
  },
})
