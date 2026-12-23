import { listModelCatalog } from '../../../model-catalog'
import { createArkChatProviderDefinition } from '../ark-shared'

const modelPrefix = 'volcengine-coding-plan/'
const defaultBaseUrl = 'https://ark.cn-beijing.volces.com/api/coding/v3'
const codingPlan = createArkChatProviderDefinition({
  id: 'volcengine-coding-plan',
  order: 7,
  name: 'Volcengine Coding Plan',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine-coding-plan.title'),
  description: 'Volcengine Coding Plan',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine-coding-plan.description'),
  modelPrefix,
  defaultBaseUrl,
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
      const apiKey = config.apiKey?.trim()
      if (!apiKey)
        return { models }

      const remote = await listModelCatalog(
        { apiKey, baseURL: config.baseUrl || defaultBaseUrl, signal: AbortSignal.timeout(5000) },
        { providerId: codingPlan.id, baseURL: defaultBaseUrl },
      ).catch(() => undefined)
      if (!remote)
        return { models }

      // Keep curated descriptions, context lengths and deprecation flags for known IDs.
      const known = new Set(models.map(model => model.id))
      for (const model of remote.models) {
        const raw = model.id.trim()
        const name = raw.startsWith(modelPrefix) ? raw.slice(modelPrefix.length).trim() : raw
        const id = modelPrefix + name
        if (!name || known.has(id))
          continue
        known.add(id)
        models.push({ ...model, id, name: model.name === model.id ? name : model.name })
      }
      return { models }
    },
  },
}
