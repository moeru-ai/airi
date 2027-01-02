import type { Provider } from '@xsai-ext/providers/core'

import type { ChatReasoningCapability } from '../../../types'

import minimaxData from '@xsai-ext/providers-data/minimax'
import minimaxCnData from '@xsai-ext/providers-data/minimax-cn'

import { z } from 'zod'

import { listModelCatalog } from '../../../model-catalog'
import { catalogReasoning } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'
import { selectMinimaxChatModels } from './models'

async function listChatModels(
  config: { apiKey: string, baseUrl?: string },
  provider: Provider,
  providerId: string,
  baseURL: string,
) {
  const catalog = await listModelCatalog(
    { apiKey: config.apiKey, baseURL: config.baseUrl ?? baseURL },
    { provider, providerId, baseURL },
  )
  const endpoint = new URL(config.baseUrl ?? baseURL)
  const official = new URL(baseURL)
  // Custom endpoints own their model identifiers and catalog order.
  if (endpoint.origin !== official.origin || endpoint.pathname.replace(/\/$/, '') !== official.pathname.replace(/\/$/, ''))
    return catalog.models
  return selectMinimaxChatModels(catalog.models, 'direct')
}

const minimaxCnConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('https://api.minimaxi.com/v1/'),
})

type MinimaxCnConfig = z.input<typeof minimaxCnConfigSchema>

const minimaxGlobalConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('https://api.minimax.io/v1/'),
})

type MinimaxGlobalConfig = z.input<typeof minimaxGlobalConfigSchema>

const switchBody: ChatReasoningCapability['switchBody'] = enabled => ({ thinking: { type: enabled ? 'enabled' : 'disabled' } })
const minimaxReasoning: ChatReasoningCapability = { of: catalogReasoning(minimaxCnData), switchBody }
const minimaxGlobalReasoning: ChatReasoningCapability = { of: catalogReasoning(minimaxData), switchBody }

export const providerMinimax = defineProvider<MinimaxCnConfig, 'minimax'>({
  id: 'minimax',
  name: 'MiniMax',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.minimax.title'),
  description: 'minimaxi.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.minimax.description'),
  tasks: ['chat'],
  capabilities: { chat: { reasoning: minimaxReasoning } },
  icon: 'i-lobe-icons:minimax',
  iconColor: 'i-lobe-icons:minimax-color',

  createProviderConfig: ({ t }) => minimaxCnConfigSchema.extend({
    apiKey: minimaxCnConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: minimaxCnConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createCatalogProvider(minimaxCnData, {
      apiKey: config.apiKey,
      baseURL: config.baseUrl ?? 'https://api.minimaxi.com/v1/',
      reasoning: minimaxReasoning,
    })
  },
  extraMethods: {
    listModels: config => listChatModels(config, minimaxCnData, 'minimax', 'https://api.minimaxi.com/v1/'),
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

export const providerMinimaxGlobal = defineProvider<MinimaxGlobalConfig, 'minimax-global'>({
  id: 'minimax-global',
  name: 'MiniMax Global',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.minimax-global.title'),
  description: 'minimax.io',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.minimax-global.description'),
  tasks: ['chat'],
  capabilities: { chat: { reasoning: minimaxGlobalReasoning } },
  icon: 'i-lobe-icons:minimax',
  iconColor: 'i-lobe-icons:minimax-color',

  createProviderConfig: ({ t }) => minimaxGlobalConfigSchema.extend({
    apiKey: minimaxGlobalConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: minimaxGlobalConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createCatalogProvider(minimaxData, {
      apiKey: config.apiKey,
      baseURL: config.baseUrl ?? 'https://api.minimax.io/v1/',
      reasoning: minimaxGlobalReasoning,
    })
  },
  extraMethods: {
    listModels: config => listChatModels(config, minimaxData, 'minimax-global', 'https://api.minimax.io/v1/'),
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
