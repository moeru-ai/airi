import type { ProviderModelCatalog } from '../../../types'

import { selectMinimaxChatModels } from '../minimax/models'

export const OPENROUTER_BASE_URL = 'https://openrouter.ai/api/v1/'

const mandatoryReasoningModels = new Set(['minimax/minimax-m3.1-flash', 'minimax/minimax-m4'])

export function createOpenRouterModelPolicy(baseUrl = OPENROUTER_BASE_URL) {
  const endpoint = URL.parse(baseUrl)
  const official = endpoint?.origin === 'https://openrouter.ai' && endpoint.pathname.replace(/\/$/, '') === '/api/v1'

  // OpenRouter routing suffixes change provider selection, but keep the model's reasoning requirements.
  const requiresReasoning = (id: string) => official && mandatoryReasoningModels.has(id.split(':', 1)[0])
  return {
    requiresReasoning,
    projectCatalog(catalog: ProviderModelCatalog): ProviderModelCatalog {
      if (!official)
        return catalog
      return {
        ...catalog,
        models: selectMinimaxChatModels(catalog.models, 'openrouter').map(model => requiresReasoning(model.id)
          ? { ...model, reasoning: { ...model.reasoning, supported: true, mandatory: true } }
          : model),
      }
    },
  }
}
