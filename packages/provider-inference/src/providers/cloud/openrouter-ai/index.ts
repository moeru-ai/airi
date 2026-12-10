import type { ChatRequestOptions } from '../../../types'

import openRouterModels from 'model-bank/openrouter'

import { createOpenRouter } from '@xsai-ext/providers/create'
import { z } from 'zod'

import { listModelCatalog } from '../../../model-catalog'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { defineProvider } from '../../registry'
import { createOpenRouterModelPolicy, OPENROUTER_BASE_URL } from './models'

export const OPENROUTER_ATTRIBUTION_HEADERS: Record<string, string> = {
  'HTTP-Referer': 'https://airi.moeru.ai/',
  'X-OpenRouter-Title': 'Project AIRI',
}

const openRouterConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(OPENROUTER_BASE_URL),
})

type OpenRouterConfig = z.input<typeof openRouterConfigSchema>

export const providerOpenRouterAI = defineProvider<OpenRouterConfig, 'openrouter-ai'>({
  id: 'openrouter-ai',
  order: 0,
  name: 'OpenRouter',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.openrouter.title'),
  description: 'openrouter.ai',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.openrouter.description'),
  tasks: ['chat'],
  capabilities: { chat: { reasoning: { modes: ['enabled', 'disabled'] } } },
  icon: 'i-lobe-icons:openrouter',

  createProviderConfig: ({ t }) => openRouterConfigSchema.extend({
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
    const base = createOpenRouter(config.apiKey, config.baseUrl)
    const policy = createOpenRouterModelPolicy(config.baseUrl)
    return {
      ...base,
      chat(model: string, options?: ChatRequestOptions) {
        const request = {
          ...base.chat(model),
          fetch: (input: RequestInfo | URL, init?: RequestInit) => {
            const headers = new Headers(init?.headers)
            for (const [k, v] of Object.entries(OPENROUTER_ATTRIBUTION_HEADERS))
              headers.set(k, v)
            return globalThis.fetch(input, { ...init, headers })
          },
        }

        if (!options?.reasoning || (options.reasoning === 'disabled' && policy.requiresReasoning(model)))
          return request

        return { ...request, reasoning: { effort: options.reasoning === 'enabled' ? 'medium' : 'none' } }
      },
    }
  },

  extraMethods: {
    listModelCatalog: async (config) => {
      const catalog = await listModelCatalog(
        { apiKey: config.apiKey, baseURL: config.baseUrl ?? OPENROUTER_BASE_URL, headers: OPENROUTER_ATTRIBUTION_HEADERS },
        { models: openRouterModels.filter(model => model.type === 'chat'), providerId: 'openrouter-ai', baseURL: OPENROUTER_BASE_URL },
      )
      return createOpenRouterModelPolicy(config.baseUrl).projectCatalog(catalog)
    },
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
