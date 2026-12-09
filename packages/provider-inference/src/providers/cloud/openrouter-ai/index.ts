import type { ChatReasoningCapability, ChatRequestOptions } from '../../../types'

import openrouterData from '@xsai-ext/providers-data/openrouter'

import { z } from 'zod'

import { listModelCatalog } from '../../../model-catalog'
import { catalogReasoning, REASONING_SWITCH } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'
import { selectMinimaxChatModels } from '../minimax/models'

export const OPENROUTER_ATTRIBUTION_HEADERS: Record<string, string> = {
  'HTTP-Referer': 'https://airi.moeru.ai/',
  'X-OpenRouter-Title': 'Project AIRI',
}

const mandatoryReasoningModels = new Set([
  'minimax/minimax-m3.1-flash',
  'minimax/minimax-m3.1-flash:free',
  'minimax/minimax-m4',
])

const openRouterConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('https://openrouter.ai/api/v1/'),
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
  capabilities: { chat: { reasoning } },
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
    const base = createCatalogProvider(openrouterData, {
      apiKey: config.apiKey,
      baseURL: config.baseUrl,
      headers: OPENROUTER_ATTRIBUTION_HEADERS,
      reasoning,
    })
    const endpoint = new URL(config.baseUrl ?? 'https://openrouter.ai/api/v1/')
    const isOpenRouter = endpoint.origin === 'https://openrouter.ai' && endpoint.pathname.replace(/\/$/, '') === '/api/v1'
    const generation = (model: string, options?: ChatRequestOptions) => {
      // These MiniMax routes require reasoning on OpenRouter, including for an older saved toggle.
      const effectiveOptions = isOpenRouter && mandatoryReasoningModels.has(model) && options?.reasoning === 'disabled'
        ? undefined
        : options
      return base.generation(model, effectiveOptions)
    }
    return {
      ...base,
      chat: generation,
      generation,
    }
  },

  extraMethods: {
    listModelCatalog: async (config) => {
      const baseURL = 'https://openrouter.ai/api/v1/'
      const catalog = await listModelCatalog(
        { apiKey: config.apiKey, baseURL: config.baseUrl ?? baseURL, headers: OPENROUTER_ATTRIBUTION_HEADERS },
        { provider: openrouterData, providerId: 'openrouter-ai', baseURL },
      )
      const endpoint = new URL(config.baseUrl ?? baseURL)
      if (endpoint.origin !== 'https://openrouter.ai' || endpoint.pathname.replace(/\/$/, '') !== '/api/v1')
        return catalog
      return {
        ...catalog,
        models: selectMinimaxChatModels(catalog.models, 'openrouter').map(model => mandatoryReasoningModels.has(model.id)
          ? { ...model, reasoning: { ...model.reasoning, mandatory: true } }
          : model),
      }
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
