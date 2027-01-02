import type { ChatReasoningCapability } from '../../../types'

import openaiData from '@xsai-ext/providers-data/openai'

import { z } from 'zod'

import { openAIProtocols } from '../../../generation'
import { generationConfigFields, generationConfigSchema, generationProviderOptions } from '../../../generation-fields'
import { listModelCatalog } from '../../../model-catalog'
import { catalogReasoning } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

const defaultBaseURL = 'https://api.openai.com/v1'

const configSchema = generationConfigSchema(openAIProtocols).extend({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(defaultBaseURL),
})

type Config = z.input<typeof configSchema>

const reasoning: ChatReasoningCapability = { of: catalogReasoning(openaiData) }

export const providerOpenAI = defineProvider<Config, 'openai'>({
  id: 'openai',
  order: 5,
  name: 'OpenAI',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.openai.title'),
  description: 'OpenAI',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.openai.description'),
  tasks: ['chat'],
  capabilities: { chat: { generation: openAIProtocols, reasoning } },
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t, config }) => configSchema.extend({
    ...generationConfigFields(openAIProtocols, { t, config }, defaultBaseURL),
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
    return createCatalogProvider(openaiData, {
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      ...generationProviderOptions(openAIProtocols, config),
      reasoning,
    })
  },

  extraMethods: {
    listModelCatalog: config => listModelCatalog(
      { apiKey: config.apiKey, baseURL: config.baseUrl ?? defaultBaseURL },
      { provider: openaiData, providerId: 'openai', baseURL: 'https://api.openai.com/v1' },
    ),
  },

  validationRequiredWhen(config) {
    return !!config.apiKey?.trim()
  },
  validators: {
    ...createOpenAICompatibleValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ModelList, ProviderValidationCheck.ChatCompletions],
      chatCompletionTokenParameter: 'max_completion_tokens',
    }),
  },
})
