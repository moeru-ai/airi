import type { GenerationRequest } from '@proj-airi/provider-inference'
import type { Tool } from '@xsai/text'

import type { Conversation } from '../messages/types'
import type { StreamEvent, StreamOptions } from '../types/llm'
import type { DecisionBudget } from './decision-budget'
import type { ResolvedStep } from './request-context'

import { mergeLeadingSystemMessages, streamTextProtocol } from './text-stream'

export { mergeLeadingSystemMessages }

/** Projects one context snapshot and streams a Chat Completions generation via `@xsai/text`. */
export function streamChatCompletions(input: {
  budget: DecisionBudget
  request: Extract<GenerationRequest, { protocol: 'chat-completions' }>
  scope: string
  conversation: Conversation
  supportsContentArray: boolean
  options?: StreamOptions
  tools?: Tool[]
  initialStep?: ResolvedStep
  onEvent: (event: StreamEvent) => Promise<void>
}) {
  return streamTextProtocol(input)
}
