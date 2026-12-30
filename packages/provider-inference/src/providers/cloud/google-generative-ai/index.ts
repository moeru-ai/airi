import type { ChatReasoningCapability } from '../../../types'

import googleData from '@xsai-ext/providers-data/google'

import { z } from 'zod'

import { generationProtocolOptions } from '../../../generation'
import { catalogReasoning } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'
import { nativeGemini } from './native'

const protocols = {
  supportedProtocols: ['chat-completions', 'gemini'],
  defaultProtocol: 'chat-completions',
} as const

const googleGenerativeConfigSchema = z.object({
  api: z.enum(protocols.supportedProtocols).default(protocols.defaultProtocol),
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('https://generativelanguage.googleapis.com/v1beta/openai/'),
})

type GoogleGenerativeConfig = z.input<typeof googleGenerativeConfigSchema>

const reasoning: ChatReasoningCapability = {
  of: catalogReasoning(googleData, {
    // The compatible endpoint turns a level into a thinking budget for Gemini 2.5.
    // https://ai.google.dev/gemini-api/docs/openai#thinking
    budgetLevels: ['minimal', 'low', 'medium', 'high'],
    // Each Gemini model since 2.5 takes these levels, also a preview that the snapshot no longer lists.
    unlisted: { choices: ['low', 'medium', 'high'] },
  }),
}

export const providerGoogleGenerativeAI = defineProvider<GoogleGenerativeConfig, 'google-generative-ai'>({
  id: 'google-generative-ai',
  order: 8,
  name: 'Google Gemini',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.google-generative-ai.title'),
  description: 'ai.google.dev',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.google-generative-ai.description'),
  tasks: ['chat'],
  capabilities: { chat: { generation: protocols, reasoning } },
  icon: 'i-lobe-icons:gemini',
  iconColor: 'i-lobe-icons:gemini-color',

  createProviderConfig: ({ t }) => googleGenerativeConfigSchema.extend({
    api: googleGenerativeConfigSchema.shape.api.meta({
      type: 'select',
      options: generationProtocolOptions(protocols),
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-protocol.description'),
    }),
    apiKey: googleGenerativeConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: googleGenerativeConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    const baseURL = config.baseUrl ?? 'https://generativelanguage.googleapis.com/v1beta/openai/'
    const catalog = createCatalogProvider(googleData, { apiKey: config.apiKey, baseURL, reasoning })
    if (config.api !== 'gemini')
      return catalog

    // Keep the existing model list. Google serves native generation one level above /openai/.
    const generation: typeof catalog.generation = (model, options) => {
      const { reasoningEffort } = catalog.generation(model, options).config
      return nativeGemini(config.apiKey, baseURL.replace(/\/openai\/?$/u, '/'), model, reasoningEffort)
    }
    return { ...catalog, chat: generation, generation }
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
