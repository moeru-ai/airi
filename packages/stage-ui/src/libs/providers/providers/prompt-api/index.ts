import type { GenerationRequest } from '@proj-airi/provider-inference'
import type { LanguageModelExpected } from 'xsai-chromium-prompt'

import { errorMessageFrom } from '@moeru/std'
import { chat } from '@xsai/text-chat'
import { checkPromptAvailability, createChatProvider } from 'xsai-chromium-prompt'
import { z } from 'zod'

import { defineProvider } from '../registry'

const openAICompatibleConfigSchema = z.object({
  apiKey: z
    .string('API Key')
    .optional(),
  baseUrl: z
    .string('Base URL')
    .optional()
    .default('http://localhost:5173/settings/providers/chat/prompt-api'),
})

type OpenAICompatibleConfig = z.input<typeof openAICompatibleConfigSchema>

export const providerPromptAPICompatible = defineProvider<OpenAICompatibleConfig>({
  id: 'prompt-api',
  name: 'Prompt API',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.prompt-api.title'),
  description: 'With the Prompt API, you can send natural language requests to the foundation model in Chrome.',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.prompt-api.description'),
  tasks: ['chat'],
  icon: 'i-simple-icons:googlechrome',
  iconColor: 'i-logos:chrome',
  requiresCredentials: false,
  createProviderConfig: () => openAICompatibleConfigSchema,
  createProvider() {
    const expectedInputs: LanguageModelExpected[] = [{ type: 'image' }]
    const legacy = createChatProvider({ expectedInputs })
    // TODO: Remove legacy v0 adapter once xsai-chromium-prompt upgrades to xsAI v1.
    const generation = (model: string): GenerationRequest => {
      const legacyRequest = legacy.chat()
      const legacyFetch = legacyRequest.fetch
      const baseURL = legacyRequest.baseURL ?? 'http://localhost/'
      const resolvedModel = legacyRequest.model || model
      const languageModel = chat({
        apiKey: legacyRequest.apiKey,
        baseURL,
        fetch: legacyFetch
          ? async (request: Request) => {
            const body = request.body ? await request.clone().text() : undefined
            return legacyFetch(new URL(request.url), {
              body,
              headers: request.headers,
              method: request.method,
              signal: request.signal,
            })
          }
          : undefined,
        headers: legacyRequest.headers ? Object.fromEntries(new Headers(legacyRequest.headers).entries()) : undefined,
        model: resolvedModel,
      })

      return {
        protocol: 'chat-completions',
        model: languageModel,
        config: {
          apiKey: legacyRequest.apiKey,
          baseURL,
          model: resolvedModel,
        },
      }
    }

    return {
      chat: generation,
      generation,
    }
  },
  validationRequiredWhen: () => true,
  validators: {
    validateConfig: [
      ({ t }) => ({
        id: 'prompt-api:check-availability',
        name: t('settings.pages.providers.catalog.edit.validators.prompt-api.check-availability.title'),
        schedule: {
          mode: 'interval',
          intervalMs: 15_000,
        },
        validator: async () => {
          const errors: Array<{ error: unknown }> = []
          let reason = ''
          try {
            const availability = await checkPromptAvailability()
            switch (availability) {
              case 'available':
                errors.length = 0
                break
              case 'downloadable':
                reason = 'The model is downloadable'
                errors.push({ error: new Error(reason) })
                break
              case 'downloading':
                reason = 'The model is downloading'
                errors.push({ error: new Error(reason) })
                break
              case 'unavailable':
                reason = 'The Prompt API is unavailable'
                errors.push({ error: new Error(reason) })
                break
              default:
                reason = 'Please refresh the page'
                errors.push({ error: new Error(reason) })
            }
          }
          catch (e) {
            const errorMessage = errorMessageFrom(e) || 'Unknown error.'
            const reason = `Connectivity check failed: ${errorMessage}`
            errors.push({ error: new Error(reason) })
          }
          return {
            errors,
            reason: errors.length > 0 ? errors.map(item => (item.error as Error).message).join(', ') : '',
            reasonKey: '',
            valid: errors.length === 0,
          }
        },
      }),
    ],
  },
  extraMethods: {
    listModels: async () => {
      return [
        {
          id: 'prompt-api-model',
          name: 'Prompt API',
          provider: 'Browser',
        },
      ]
    },
  },
})
