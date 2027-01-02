import type { Conversation } from '@proj-airi/core-agent'

import type {
  DualPathConsultConsciousnessPayload,
  DualPathConsultConsciousnessResponse,
} from '../../../shared/eventa/dual-path'

import { stripPairedReasoningBlocks } from '../../../shared/auto-approval-review'

export interface DualPathConsciousnessConsultOptions {
  request: DualPathConsultConsciousnessPayload
  signal: AbortSignal
  consciousnessConfigured: boolean
  activeProvider: string
  activeModel: string
  generateText: (conversation: Conversation, signal: AbortSignal) => Promise<string>
}

export async function runDualPathConsciousnessConsult(
  options: DualPathConsciousnessConsultOptions,
): Promise<DualPathConsultConsciousnessResponse> {
  if (options.signal.aborted)
    throw options.signal.reason ?? new Error('Consciousness delegation was cancelled.')
  const providerId = options.activeProvider.trim()
  const model = options.activeModel.trim()
  if (!options.consciousnessConfigured || !providerId || !model)
    throw new Error('AIRI Consciousness model is not configured.')
  if (providerId === 'airi-open-local')
    throw new Error('Cannot delegate to local open-local model itself.')
  const conversation: Conversation = {
    turns: [
      { id: 'dual-path-delegate-system', type: 'system', authority: 'system', content: [{ type: 'text', text: options.request.systemPrompt }] },
      { id: 'dual-path-delegate-packet', type: 'user', content: [{ type: 'text', text: options.request.userPrompt }] },
    ],
  }
  const rawReply = await options.generateText(conversation, options.signal)
  const text = stripPairedReasoningBlocks(rawReply).trim()
  return { text, providerId, model }
}
