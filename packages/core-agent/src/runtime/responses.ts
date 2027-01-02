import type { GenerationRequest, HostedTool } from '@proj-airi/provider-inference'
import type { Tool } from '@xsai/text'

import type { Conversation } from '../messages/types'
import type { StreamOptions } from '../types/llm'
import type { ResolvedStep } from './request-context'

import { streamTextProtocol } from './text-stream'

/** Projects one context snapshot and streams a Responses generation via `@xsai/text`. */
export function streamResponses(input: {
  request: Extract<GenerationRequest, { protocol: 'responses' }>
  webSearch?: HostedTool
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
