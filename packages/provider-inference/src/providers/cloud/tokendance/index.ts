import type { GenerationProvider } from '../../../types'

import { z } from 'zod'

import * as v from 'valibot'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createOpenAICompatibleProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

const gateway = 'https://tokendance.space/gateway/v1/'

// NOTICE:
// The provider registry requires a Zod schema for the settings form.
// Use Valibot when createProviderConfig in types.ts accepts it.
const configSchema = z.object({ apiKey: z.string().trim().min(1) })
type Config = z.input<typeof configSchema>

const catalog = v.object({
  data: v.array(v.object({
    id: v.pipe(v.string(), v.nonEmpty()),
    name: v.optional(v.string()),
    context_length: v.optional(v.number()),
    supported_protocols: v.nullish(v.array(v.string())),
  })),
})

const checks = createOpenAICompatibleValidators<Config>({ checks: [ProviderValidationCheck.ModelList] })

export const providerTokenDance = defineProvider<Config, 'tokendance'>({
  id: 'tokendance',
  name: 'TokenDance',
  nameLocalize: () => 'TokenDance',
  description: 'tokendance.space',
  descriptionLocalize: () => 'tokendance.space',
  tasks: ['chat'],
  icon: 'i-airi-icons:tokendance',

  createProviderConfig: ({ t }) => configSchema.extend({
    apiKey: configSchema.shape.apiKey.meta({
      labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
      descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
      placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
      type: 'password',
    }),
  }),
  onboardingFields: ({ t }) => [{
    key: 'apiKey',
    type: 'password',
    label: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
    description: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
    placeholder: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
    required: true,
  }],
  createProvider(config) {
    const provider = createOpenAICompatibleProvider({
      apiKey: config.apiKey.trim(),
      baseURL: gateway,
      headers: { 'X-App-URL': 'https://airi.moeru.ai' },
    })
    const generation: GenerationProvider['generation'] = (model, options) => {
      const request = provider.generation(model, options)
      if (!model.startsWith('deepseek-'))
        return request

      return {
        ...request,
        model: (input) => {
          const { tools } = input
          if (!tools?.some(tool => tool.strict) || tools.every(tool => tool.strict))
            return request.model(input)

          // DeepSeek requires one mode for all functions. Tools with optional arguments need non-strict mode.
          // https://api-docs.deepseek.com/guides/tool_calls/
          return request.model({ ...input, tools: tools.map(tool => ({ ...tool, strict: false })) })
        },
      }
    }
    return { ...provider, chat: generation, generation }
  },
  extraMethods: {
    async listModels() {
      const response = await fetch(`${gateway}models`, { signal: AbortSignal.timeout(10000) })
      if (!response.ok)
        throw new Error(`TokenDance model list failed (HTTP ${response.status}).`)

      const { data } = v.parse(catalog, await response.json())
      return data
        // MiMo also uses Chat Completions to synthesize speech.
        .filter(model => model.supported_protocols?.includes('openai:chat-completions') && !/(?:^|-)tts(?:-|$)/i.test(model.id))
        .map(model => ({
          id: model.id,
          name: model.name || model.id,
          provider: 'tokendance',
          contextLength: model.context_length,
        }))
    },
  },
  validationRequiredWhen: config => !!config.apiKey?.trim(),
  validators: {
    validateProvider: [
      // The public model list accepts anonymous requests. Check the key without generating a reply.
      ({ t }) => ({
        id: 'tokendance:check-key',
        name: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
        schedule: { mode: 'once' },
        async validator(config) {
          const apiKey = config.apiKey?.trim()
          if (!apiKey)
            throw new Error('Enter a TokenDance API key.')

          const response = await fetch('https://tokendance.space/portal/api/v1/key', {
            headers: { Authorization: `Bearer ${apiKey}` },
            redirect: 'error',
            signal: AbortSignal.timeout(10000),
          })
          if (!response.ok)
            throw new Error(`TokenDance key check failed (HTTP ${response.status}).`)

          const key = await response.json()
          if (typeof key?.effective_rpm !== 'number')
            throw new Error('TokenDance returned an invalid key response.')

          return { valid: true, reason: '', reasonKey: '', errors: [] }
        },
      }),
      ...checks?.validateProvider ?? [],
    ],
  },
})
