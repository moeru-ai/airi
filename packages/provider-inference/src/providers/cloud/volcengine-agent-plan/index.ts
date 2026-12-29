import { createArkChatProviderDefinition } from '../ark-shared'

export const providerVolcengineAgentPlan = createArkChatProviderDefinition({
  id: 'volcengine-agent-plan',
  order: 7,
  name: 'Volcengine Agent Plan',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine-agent-plan.title'),
  description: 'Volcengine Agent Plan',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.volcengine-agent-plan.description'),
  modelPrefix: 'volcengine-agent-plan/',
  defaultBaseUrl: 'https://ark.cn-beijing.volces.com/api/plan/v3',
  icon: 'i-lobe-icons:volcengine',
  iconColor: 'i-lobe-icons:volcengine',
  // Validation probes the first model, so the retiring models stay last.
  models: [
    { id: 'doubao-seed-2.0-mini', contextLength: 256000 },
    { id: 'doubao-seed-2.1-lite', contextLength: 1024000 },
    { id: 'glm-5.3-flash', contextLength: 1024000 },
    { id: 'doubao-seed-2.2-turbo', contextLength: 1024000 },
    { id: 'coze-2.2-turbo', contextLength: 1024000 },
    { id: 'kimi-k3.2-flash', contextLength: 1049000 },
    { id: 'doubao-seed-2.1-pro', contextLength: 1024000 },
    { id: 'doubao-seed-evolving', contextLength: 1024000 },
    { id: 'minimax-m4', contextLength: 1049000 },
    { id: 'glm-5.4', contextLength: 1024000 },
    { id: 'deepseek-v4-pro', contextLength: 1024000 },
    { id: 'kimi-k3.1-pro', contextLength: 1024000 },
    { id: 'deepseek-v4.1-flash-1214', contextLength: 1024000 },
    { id: 'deepseek-v4.1-flash-economy', contextLength: 1024000 },
    {
      id: 'deepseek-v4-flash',
      contextLength: 1024000,
      deprecated: true,
      descriptionKey: 'settings.pages.providers.provider.volcengine-agent-plan.models.legacy.description',
    },
    {
      id: 'glm-5.3',
      contextLength: 1024000,
      deprecated: true,
      descriptionKey: 'settings.pages.providers.provider.volcengine-agent-plan.models.legacy.description',
    },
    {
      id: 'kimi-k2.8-preview',
      contextLength: 1024000,
      deprecated: true,
      descriptionKey: 'settings.pages.providers.provider.volcengine-agent-plan.models.legacy.description',
    },
  ],
})
