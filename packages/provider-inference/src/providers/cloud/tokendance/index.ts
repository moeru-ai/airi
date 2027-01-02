import { z } from 'zod'

import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { defineProvider } from '../../registry'
import { checkKey, createClient, listModels } from './client'

// NOTICE:
// The provider registry requires a Zod schema for the settings form.
// Use Valibot when createProviderConfig in types.ts accepts it.
const configSchema = z.object({ apiKey: z.string().trim().min(1) })
type Config = z.input<typeof configSchema>

function hasApiKey(config: Config) {
  return configSchema.safeParse(config).success
}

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
  createProvider: config => createClient(config.apiKey),
  extraMethods: { listModels },
  validationRequiredWhen: hasApiKey,
  validators: {
    validateConfig: [
      ({ t }) => ({
        id: 'tokendance:check-config',
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator(config) {
          const valid = hasApiKey(config)
          const reason = valid ? '' : 'Enter a TokenDance API key.'
          return { valid, reason, reasonKey: '', errors: valid ? [] : [{ error: new Error(reason) }] }
        },
      }),
    ],
    validateProvider: [
      ({ t }) => ({
        id: 'tokendance:check-key',
        name: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
        schedule: { mode: 'once' },
        async validator(config) {
          await checkKey(config.apiKey)
          return { valid: true, reason: '', reasonKey: '', errors: [] }
        },
      }),
      ...checks?.validateProvider ?? [],
    ],
  },
})
