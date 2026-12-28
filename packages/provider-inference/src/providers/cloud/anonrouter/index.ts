import { z } from 'zod'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

const ANONROUTER_DEFAULT_BASE_URL = 'https://api.anonrouter.ai/v1'

const anonRouterConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(ANONROUTER_DEFAULT_BASE_URL),
})

type AnonRouterConfig = z.input<typeof anonRouterConfigSchema>

export const providerAnonRouter = defineProvider<AnonRouterConfig, 'anonrouter'>({
  id: 'anonrouter',
  name: 'AnonRouter',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.anonrouter.title'),
  description: 'anonrouter.ai',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.anonrouter.description'),
  tasks: ['chat'],
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t }) => anonRouterConfigSchema.extend({
    apiKey: anonRouterConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: anonRouterConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createOpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseUrl || ANONROUTER_DEFAULT_BASE_URL,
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
