import type { Provider } from '@xsai-ext/providers/core'

import type { ChatReasoningCapability } from '../../../types'

import alibabaData from '@xsai-ext/providers-data/alibaba'
import alibabaCnData from '@xsai-ext/providers-data/alibaba-cn'

import { z } from 'zod'

import { alibabaProtocols } from '../../../generation'
import { generationConfigFields, generationConfigSchema, generationProviderOptions } from '../../../generation-fields'
import { catalogReasoning, REASONING_SWITCH } from '../../../reasoning'
import { ProviderValidationCheck } from '../../../types'
import { createOpenAICompatibleValidators } from '../../../validators'
import { createCatalogProvider } from '../../../xsai'
import { defineProvider } from '../../registry'

/** Hybrid Qwen models take a thinking switch in the request body. https://help.aliyun.com/zh/model-studio/deep-thinking */
const switchBody: ChatReasoningCapability['switchBody'] = enabled => ({ enable_thinking: enabled })

const configSchema = generationConfigSchema(alibabaProtocols).extend({
  apiKey: z
    .string('API Key'),
  baseUrl: z
    .string('Base URL')
    .optional(),
})

type AlibabaConfig = z.input<typeof configSchema>

/**
 * Defines the chat provider of one Model Studio region. China and the international site have separate keys,
 * endpoints, and model catalogs.
 */
function defineAlibabaProvider<const TId extends string>(region: {
  id: TId
  name: string
  description: string
  catalog: Provider
  defaultBaseURL: string
}) {
  const reasoning: ChatReasoningCapability = { of: catalogReasoning(region.catalog, { unlisted: REASONING_SWITCH }), switchBody }
  const schema = configSchema.extend({ baseUrl: configSchema.shape.baseUrl.default(region.defaultBaseURL) })

  return defineProvider<AlibabaConfig, TId>({
    id: region.id,
    name: region.name,
    nameLocalize: ({ t }) => t(`settings.pages.providers.provider.${region.id}.title`),
    description: region.description,
    descriptionLocalize: ({ t }) => t(`settings.pages.providers.provider.${region.id}.description`),
    tasks: ['chat'],
    capabilities: { chat: { generation: alibabaProtocols, reasoning } },
    icon: 'i-lobe-icons:alibabacloud',

    createProviderConfig: ({ t, config }) => schema.extend({
      ...generationConfigFields(alibabaProtocols, { t, config }, region.defaultBaseURL),
      apiKey: schema.shape.apiKey.meta({
        labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.label'),
        descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.description'),
        placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.api-key.placeholder'),
        type: 'password',
      }),
      baseUrl: schema.shape.baseUrl.meta({
        labelLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.label'),
        descriptionLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.description'),
        placeholderLocalized: t('settings.pages.providers.catalog.edit.config.common.fields.field.base-url.placeholder'),
      }),
    }),
    createProvider(config) {
      return createCatalogProvider(region.catalog, {
        apiKey: config.apiKey,
        baseURL: config.baseUrl || region.defaultBaseURL,
        ...generationProviderOptions(alibabaProtocols, config),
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
}

export const providerAlibabaBailian = defineAlibabaProvider({
  id: 'alibaba-bailian',
  name: 'Alibaba Cloud Bailian',
  description: 'bailian.console.aliyun.com',
  catalog: alibabaCnData,
  defaultBaseURL: 'https://dashscope.aliyuncs.com/compatible-mode/v1',
})

export const providerAlibabaBailianIntl = defineAlibabaProvider({
  id: 'alibaba-bailian-intl',
  name: 'Alibaba Cloud Model Studio',
  description: 'modelstudio.console.alibabacloud.com',
  catalog: alibabaData,
  defaultBaseURL: 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
})
