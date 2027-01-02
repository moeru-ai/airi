import type { GenerationRequest } from '@proj-airi/provider-inference'
import type { Tool } from '@xsai/text'

import type { Conversation } from '../messages/types'
import type { StreamOptions } from '../types/llm'
import type { ResolvedStep } from './request-context'

import { streamTextProtocol } from './text-stream'

/** Projects one context snapshot and streams a Chat Completions generation via `@xsai/text`. */
export function streamChatCompletions(input: {
  request: Extract<GenerationRequest, { protocol: 'chat-completions' }>
  /** Whether the request can use the search model of its provider. */
  searchAllowed?: boolean
  scope: string
  conversation: Conversation
  supportsContentArray: boolean
  options?: StreamOptions
  tools?: Tool[]
  initialStep?: ResolvedStep
}) {
  return streamTextProtocol(input)
}
