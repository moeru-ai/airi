import { createArkChatProviderDefinition, resolveArkModelCatalog } from '../ark-shared'

const route = {
  id: 'volcengine-coding-plan',
  modelPrefix: 'volcengine-coding-plan/',
  defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/coding/v3',
} as const

const codingPlan = createArkChatProviderDefinition({
  ...route,
  order: 7,
  name: 'Volcengine Coding Plan',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine-coding-plan.title'),
  description: 'Volcengine Coding Plan',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine-coding-plan.description'),
  icon: 'i-lobe-icons:volcengine',
  iconColor: 'i-lobe-icons:volcengine',
  models: [
    {
      id: 'ark-code-latest',
      descriptionKey: 'settings.pages.providers.provider.volcengine-coding-plan.models.ark-code-latest.description',
    },
    { id: 'doubao-seed-2.1-turbo', contextLength: 256000 },
    { id: 'doubao-seed-2.0-lite', contextLength: 256000 },
    { id: 'minimax-m3', contextLength: 1024000 },
    { id: 'kimi-k2.7-code', contextLength: 256000 },
    { id: 'glm-5.3', contextLength: 1024000 },
    { id: 'deepseek-v4-flash', contextLength: 1024000 },
    { id: 'deepseek-v4-pro', contextLength: 1024000 },
    {
      id: 'doubao-seed-2.0-code',
      contextLength: 256000,
      deprecated: true,
      descriptionKey: 'settings.pages.providers.provider.volcengine-coding-plan.models.legacy.description',
    },
    {
      id: 'doubao-seed-2.0-pro',
      contextLength: 256000,
      deprecated: true,
      descriptionKey: 'settings.pages.providers.provider.volcengine-coding-plan.models.legacy.description',
    },
  ],
})

// Validation uses the built-in list. Only the model picker needs a live catalog.
export const providerVolcengineCodingPlan: typeof codingPlan = {
  ...codingPlan,
  extraMethods: {
    ...codingPlan.extraMethods,
    async listModelCatalog(config, provider, context) {
      const models = await codingPlan.extraMethods!.listModels!(config, provider, context)
      return resolveArkModelCatalog(config, models, route)
    },
  },
}
