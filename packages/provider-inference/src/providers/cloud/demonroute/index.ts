import type { ChatReasoningCapability } from '../../../types'

import { z } from 'zod'

import { REASONING_SWITCH } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

export const DEMONROUTE_DEFAULT_BASE_URL = 'https://api.demonroute.com/v1/'

// NOTICE:
// `defineProvider` requires `createProviderConfig` to return a `zod` `$ZodType`
// (`packages/provider-inference/src/types.ts`), so provider definitions in this
// package use `zod` at that schema boundary instead of `valibot`.
const demonrouteConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default(DEMONROUTE_DEFAULT_BASE_URL),
})

type DemonRouteConfig = z.input<typeof demonrouteConfigSchema>

const reasoning: ChatReasoningCapability = {
  of: () => REASONING_SWITCH,
  switchBody: enabled => ({ chat_template_kwargs: { enable_thinking: enabled } }),
}

export const providerDemonRoute = defineProvider<DemonRouteConfig, 'demonroute'>({
  id: 'demonroute',
  name: 'DemonRoute',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.demonroute.title'),
  description: 'demonroute.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.demonroute.description'),
  tasks: ['chat'],
  capabilities: { chat: { reasoning } },
  icon: 'i-lobe-icons:openai',

  createProviderConfig: ({ t }) => demonrouteConfigSchema.extend({
    apiKey: demonrouteConfigSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
    baseUrl: demonrouteConfigSchema.shape.baseUrl.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
    }),
  }),
  createProvider(config) {
    return createOpenAICompatibleProvider({
      apiKey: config.apiKey,
      baseURL: config.baseUrl || DEMONROUTE_DEFAULT_BASE_URL,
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
