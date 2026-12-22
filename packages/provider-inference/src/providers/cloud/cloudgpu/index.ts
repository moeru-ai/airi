import type { ModelInfo } from '../../../types'

import { z } from 'zod'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

export const CLOUDGPU_DEFAULT_BASE_URL = 'https://cloudgpu.app/v1/'

const cloudgpuConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(CLOUDGPU_DEFAULT_BASE_URL),
})

type CloudgpuConfig = z.input<typeof cloudgpuConfigSchema>

interface CloudgpuModel {
  id: string
  name?: string
  type?: string
}

export function toCloudgpuChatModels(models: CloudgpuModel[]): ModelInfo[] {
  return models
    .filter(model => model.type === 'chat')
    .map(model => ({
      id: model.id,
      name: model.name || model.id,
      provider: 'cloudgpu',
    }))
}

export const providerCloudgpu = defineProvider<CloudgpuConfig, 'cloudgpu'>({
  id: 'cloudgpu',
  name: 'CloudGPU',
  nameLocalize: () => 'CloudGPU',
  description: 'OpenAI-compatible model API and GPU cloud',
  descriptionLocalize: () => 'OpenAI-compatible model API and GPU cloud',
  tasks: ['chat'],
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t }) => cloudgpuConfigSchema.extend({
    apiKey: cloudgpuConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: cloudgpuConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createOpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseUrl || CLOUDGPU_DEFAULT_BASE_URL,
    })
  },

  extraMethods: {
    async listModels(config) {
      const baseUrl = (config.baseUrl || CLOUDGPU_DEFAULT_BASE_URL).replace(/\/?$/, '/')
      const response = await fetch(`${baseUrl}models`, {
        headers: { Authorization: `Bearer ${config.apiKey}` },
      })
      if (!response.ok)
        throw new Error(`Failed to list CloudGPU models: ${response.status} ${response.statusText}`)

      const body = await response.json() as { data?: CloudgpuModel[] }
      return toCloudgpuChatModels(body.data ?? [])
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
