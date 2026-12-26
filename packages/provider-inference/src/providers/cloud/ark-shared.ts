import type { ChatReasoningCapability, ChatRequestOptions, ModelInfo, ProviderDefinition, ProviderModelCatalog } from '../../types'

import { z } from 'zod'

import { listModelCatalog } from '../../model-catalog'
import { REASONING_SWITCH } from '../../reasoning'
import { ProviderValidationCheck } from '../../types'
import { createOpenAICompatibleValidators } from '../../validators'
import { createOpenAICompatibleProvider } from '../../xsai'
import { defineProvider } from '../registry'

const arkProviderConfigSchema = z.object({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL'),
})

interface ArkModelSpec {
  id: string
  contextLength?: number
  deprecated?: boolean
  descriptionKey?: string
}

interface ArkProviderDefinitionOptions<TId extends string = string> {
  id: TId
  order: number
  name: string
  nameLocalize: ProviderDefinition['nameLocalize']
  description: string
  descriptionLocalize: ProviderDefinition['descriptionLocalize']
  modelPrefix: string
  defaultBaseUrl: string
  icon: string
  iconColor?: string
  models: ArkModelSpec[]
}

const reasoning: ChatReasoningCapability = {
  of: () => REASONING_SWITCH,
  switchBody: enabled => ({ thinking: { type: enabled ? 'enabled' : 'disabled' } }),
}

function stripModelPrefix(modelId: string, modelPrefix: string) {
  return modelId.startsWith(modelPrefix)
    ? modelId.slice(modelPrefix.length)
    : modelId
}

/** Discovery can add models to the picker. Validation and known IDs always use the curated list. */
export async function resolveArkModelCatalog(
  config: Partial<z.infer<typeof arkProviderConfigSchema>>,
  builtIns: ModelInfo[],
  route: Pick<ArkProviderDefinitionOptions, 'id' | 'defaultBaseUrl' | 'modelPrefix'>,
): Promise<ProviderModelCatalog> {
  const apiKey = config.apiKey?.trim()
  if (!apiKey)
    return { models: builtIns }

  const { id: providerId, defaultBaseUrl, modelPrefix } = route
  const remote = await listModelCatalog(
    { apiKey, baseURL: config.baseUrl || defaultBaseUrl, signal: AbortSignal.timeout(5000) },
    { providerId, baseURL: defaultBaseUrl },
  ).catch(() => undefined)
  if (!remote)
    return { models: builtIns }

  const models = [...builtIns]
  const known = new Set(models.map(model => model.id))
  for (const model of remote.models) {
    const name = stripModelPrefix(model.id.trim(), modelPrefix).trim()
    const id = modelPrefix + name
    if (!name || known.has(id))
      continue
    known.add(id)
    models.push({ ...model, id, name: model.name === model.id ? name : model.name })
  }
  return { models }
}

export function createArkChatProviderDefinition<const TId extends string>(options: ArkProviderDefinitionOptions<TId>) {
  const {
    id,
    order,
    name,
    nameLocalize,
    description,
    descriptionLocalize,
    modelPrefix,
    defaultBaseUrl,
    icon,
    iconColor,
    models,
  } = options

  return defineProvider({
    id,
    order,
    name,
    nameLocalize,
    description,
    descriptionLocalize,
    tasks: ['chat'],
    capabilities: { chat: { reasoning } },
    icon,
    iconColor,

    createProviderConfig: ({ t }) => arkProviderConfigSchema.extend({
      apiKey: arkProviderConfigSchema.shape.apiKey.meta({
        labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
        descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
        placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
        type: 'password',
      }),
      baseUrl: arkProviderConfigSchema.shape.baseUrl.default(defaultBaseUrl).meta({
        labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
        descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
        placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
      }),
    }),
    createProvider(config) {
      const apiKey = config.apiKey ?? ''
      const baseURL = config.baseUrl ?? defaultBaseUrl
      const baseProvider = createOpenAICompatibleProvider({ apiKey, baseURL, reasoning })
      const generation = (model: string, requestOptions?: ChatRequestOptions) =>
        baseProvider.generation(stripModelPrefix(model, modelPrefix), requestOptions)

      return {
        ...baseProvider,
        chat: generation,
        generation,
      }
    },

    extraMethods: {
      listModels: async (_config, _provider, contextOptions) => models.map((model) => {
        const modelInfo: ModelInfo = {
          id: `${modelPrefix}${model.id}`,
          name: model.id,
          provider: id,
        }
        if (model.contextLength !== undefined) {
          modelInfo.contextLength = model.contextLength
        }
        if (model.deprecated !== undefined) {
          modelInfo.deprecated = model.deprecated
        }
        if (model.descriptionKey !== undefined && contextOptions) {
          modelInfo.description = contextOptions.t(model.descriptionKey)
        }
        return modelInfo
      }),
    },
    validationRequiredWhen(config) {
      return !!config.apiKey?.trim()
    },
    validators: {
      ...createOpenAICompatibleValidators({
        checks: [ProviderValidationCheck.Connectivity, ProviderValidationCheck.ModelList, ProviderValidationCheck.ChatCompletions],
        normalizeModelId: modelId => stripModelPrefix(modelId, modelPrefix),
      }),
    },
  })
}
