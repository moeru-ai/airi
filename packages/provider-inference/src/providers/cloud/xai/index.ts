import type { ChatReasoningCapability } from '../../../types'

import xaiData from '@xsai-ext/providers-data/xai'

import { z } from 'zod'

import { xaiProtocols } from '../../../generation'
import { generationConfigFields, generationConfigSchema, generationProviderOptions } from '../../../generation-fields'
import { catalogReasoning } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

const defaultBaseURL = 'https://api.x.ai/v1/'

const xaiConfigSchema = generationConfigSchema(xaiProtocols).extend({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(defaultBaseURL),
})

type XAIConfig = z.input<typeof xaiConfigSchema>

const reasoning: ChatReasoningCapability = { of: catalogReasoning(xaiData) }

export const providerXAI = defineProvider<XAIConfig, 'xai'>({
  id: 'xai',
  name: 'xAI',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.xai.title'),
  description: 'x.ai',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.xai.description'),
  tasks: ['chat'],
  capabilities: { chat: { generation: xaiProtocols, reasoning } },
  icon: 'i-lobe-icons:xai',

  createProviderConfig: ({ t, config }) => xaiConfigSchema.extend({
    ...generationConfigFields(xaiProtocols, { t, config }, defaultBaseURL),
    apiKey: xaiConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: xaiConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createCatalogProvider(xaiData, {
      apiKey: config.apiKey,
      baseURL: config.baseUrl ?? defaultBaseURL,
      ...generationProviderOptions(xaiProtocols, config),
      reasoning,
    })
  },

  validationRequiredWhen(config) {
    return !!config.apiKey?.trim()
  },
  validators: {
    ...createOpenAICompatibleValidators({
      checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ModelList, ProviderValidationCheck.ChatCompletions],
    }),
  },
})
