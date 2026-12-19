import { z } from 'zod'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

const openPathsConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('https://openpaths.io/v1'),
})

type OpenPathsConfig = z.input<typeof openPathsConfigSchema>

export const providerOpenPaths = defineProvider<OpenPathsConfig, 'openpaths'>({
  id: 'openpaths',
  name: 'OpenPaths',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.openpaths.title'),
  description: 'openpaths.io',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.openpaths.description'),
  tasks: ['chat'],
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t }) => openPathsConfigSchema.extend({
    apiKey: openPathsConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: openPathsConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createOpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseUrl ?? 'https://openpaths.io/v1',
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
