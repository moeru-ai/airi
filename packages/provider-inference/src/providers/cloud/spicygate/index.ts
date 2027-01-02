import type { ModelInfo } from '../../../types'

import { z } from 'zod'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

/** Default OpenAI-compatible API endpoint for SpicyGate. */
export const SPICYGATE_DEFAULT_BASE_URL = 'https://spicygate.cc/v1/'

// NOTICE:
// `defineProvider` requires `createProviderConfig` to return a `zod` `$ZodType`
// (`packages/provider-inference/src/types.ts`), so provider definitions in this
// package use `zod` at that schema boundary instead of `valibot`.
const spicygateConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(SPICYGATE_DEFAULT_BASE_URL),
})

type SpicyGateConfig = z.input<typeof spicygateConfigSchema>

/** Raw model entry returned by SpicyGate `/v1/models` or an OpenAI-compatible proxy. */
export interface SpicyGateModel {
  id: string
  kind?: string
  type?: string
  label?: string
  name?: string
  desc?: string
  description?: string
  input_modalities?: string[]
  context_length?: number
}

/**
 * Filters SpicyGate `/models` entries down to chat models.
 *
 * SpicyGate also lists image and video task models under `/models`. This filter keeps media models out of chat model
 * pickers and validation probes while preserving standard OpenAI-compatible entries that omit `kind`.
 *
 * @example
 * toSpicyGateChatModels([{ id: 'roleplay-chat', kind: 'chat', label: 'Roleplay Chat' }, { id: 'wan3-t2v', kind: 'video' }])
 * // => [{ id: 'roleplay-chat', name: 'Roleplay Chat', provider: 'spicygate' }]
 */
export function toSpicyGateChatModels(models: SpicyGateModel[]): ModelInfo[] {
  return models
    .filter(model => (!model.kind || model.kind === 'chat') && (!model.type || model.type === 'chat'))
    .map((model) => {
      const description = model.desc ?? model.description
      return {
        id: model.id,
        name: model.label || model.name || model.id,
        provider: 'spicygate',
        ...(description !== undefined && { description }),
        ...(model.input_modalities !== undefined && { inputModalities: model.input_modalities }),
        ...(model.context_length !== undefined && { contextLength: model.context_length }),
        ...(model.input_modalities?.includes('image') && { metadata: { abilities: { vision: true } } }),
      }
    })
}

export const providerSpicyGate = defineProvider<SpicyGateConfig, 'spicygate'>({
  id: 'spicygate',
  name: 'SpicyGate',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.spicygate.title'),
  description: 'spicygate.cc',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.spicygate.description'),
  tasks: ['chat'],
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t }) => spicygateConfigSchema.extend({
    apiKey: spicygateConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: spicygateConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createOpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseUrl || SPICYGATE_DEFAULT_BASE_URL,
    })
  },

  extraMethods: {
    async listModels(config) {
      const baseUrl = (config.baseUrl || SPICYGATE_DEFAULT_BASE_URL).replace(/\/?$/, '/')
      const response = await fetch(`${baseUrl}models`, {
        headers: config.apiKey ? { Authorization: `Bearer ${config.apiKey}` } : undefined,
      })
      if (!response.ok)
        throw new Error(`Failed to list SpicyGate models: ${response.status} ${response.statusText}`)

      const body = await response.json() as { data?: SpicyGateModel[] }
      if (!Array.isArray(body.data))
        return []

      return toSpicyGateChatModels(body.data)
    },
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
