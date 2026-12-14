import type { ModelInfo } from '../../../types'

import { z } from 'zod'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

export const HOPSCOTCH_DEFAULT_BASE_URL = 'https://api.hopscotchlabs.ai/v1/'

const hopscotchConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(HOPSCOTCH_DEFAULT_BASE_URL),
})

type HopscotchConfig = z.input<typeof hopscotchConfigSchema>

interface HopscotchModel {
  id: string
  uniblock?: {
    display_name?: string
    context_window_tokens?: number
    endpoint_families?: string[]
  }
}

/**
 * Hopscotch's `/models` also lists embedding, image, video and speech models.
 * Keep the models that serve Chat Completions, so model pickers and the
 * chat validation probe only see chat models. An entry without a `uniblock`
 * object carries no endpoint data, so it stays in the list as a chat model.
 */
export function toHopscotchChatModels(models: HopscotchModel[]): ModelInfo[] {
  return models
    .filter(model => !model.uniblock || model.uniblock.endpoint_families?.includes('chat_completions'))
    .map(model => ({
      id: model.id,
      name: model.uniblock?.display_name || model.id,
      provider: 'hopscotch',
      contextLength: model.uniblock?.context_window_tokens,
    }))
}

export const providerHopscotch = defineProvider<HopscotchConfig, 'hopscotch'>({
  id: 'hopscotch',
  name: 'Hopscotch',
  nameLocalize: () => 'Hopscotch',
  description: 'hopscotchlabs.ai',
  descriptionLocalize: () => 'hopscotchlabs.ai',
  tasks: ['chat'],
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t }) => hopscotchConfigSchema.extend({
    apiKey: hopscotchConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: hopscotchConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createOpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseUrl ?? HOPSCOTCH_DEFAULT_BASE_URL,
    })
  },

  extraMethods: {
    async listModels(config) {
      const baseUrl = (config.baseUrl || HOPSCOTCH_DEFAULT_BASE_URL).replace(/\/?$/, '/')
      const response = await fetch(`${baseUrl}models`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
      })
      if (!response.ok)
        throw new Error(`Failed to list Hopscotch models: ${response.status} ${response.statusText}`)

      const body = await response.json() as { data?: HopscotchModel[] }
      return toHopscotchChatModels(body.data ?? [])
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
