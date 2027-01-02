import type { GenerationRequest } from '@proj-airi/provider-inference'
import type { Tool } from '@xsai/text'

import type { Conversation } from '../messages/types'
import type { StreamOptions } from '../types/llm'
import type { ResolvedStep } from './request-context'

import { streamTextProtocol } from './text-stream'

/** Projects one context snapshot and streams a Responses generation via `@xsai/text`. */
export function streamResponses(input: {
  request: Extract<GenerationRequest, { protocol: 'responses' }>
  searchAllowed?: boolean
  conversation: Conversation
  scope: string
  options?: StreamOptions
  tools?: Tool[]
  initialStep?: ResolvedStep
}) {
  return streamTextProtocol({
    ...input,
    supportsContentArray: true,
  })
}
