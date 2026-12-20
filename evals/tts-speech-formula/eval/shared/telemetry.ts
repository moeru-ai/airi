import type { CollectResult, LanguageModelOptions } from '@xsai/text'
import type { TaskRunContext } from 'vieval/config'

import { generateText } from '@xsai/text'
import { chat } from '@xsai/text-chat'
import { emitChatModelErrorTelemetry, emitChatModelRequestTelemetry, emitChatModelResponseTelemetry } from 'vieval/plugins/chat-models'

export type GenerateTextResult = CollectResult

export interface GenerateTextOptions extends LanguageModelOptions {
  apiKey?: string
  baseURL: string | URL
  model: string
}

/**
 * Converts xsai usage to the Chat Completions field names that the vieval viewer reads.
 * xsai normalizes the provider usage to camel case, so the provider's own names are gone at this point.
 *
 * @example
 * usageRecord({ inputTokens: 120, outputTokens: 30, totalTokens: 150 })
 * // => { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }
 */
export function usageRecord(usage: CollectResult['totalUsage']): Record<string, number> {
  return { completion_tokens: usage?.outputTokens ?? 0, prompt_tokens: usage?.inputTokens ?? 0, total_tokens: usage?.totalTokens ?? 0 }
}

/**
 * Calls a chat model and reports the call to vieval: one `inference.requested` event, then `inference.responded` with the
 * token usage and the latency, or `inference.failed`. The viewer sums the usage per case and per model.
 *
 * Only calls that reach the provider report usage. A cached answer makes no call, so a report shows what the run spent.
 */
export async function generateTextWithTelemetry(context: TaskRunContext, role: string, options: GenerateTextOptions): Promise<GenerateTextResult> {
  const { apiKey, baseURL, model: modelName, ...modelOptions } = options
  const provider = { id: role, model: modelName }
  emitChatModelRequestTelemetry(context, { data: { role }, provider })
  const startedAt = performance.now()
  try {
    const result = await generateText(chat({ apiKey, baseURL, model: modelName }), modelOptions)
    emitChatModelResponseTelemetry(context, {
      latencyMs: Math.round(performance.now() - startedAt),
      provider,
      response: { usage: usageRecord(result.totalUsage) },
    })
    return result
  }
  catch (error) {
    emitChatModelErrorTelemetry(context, { error, provider })
    throw error
  }
}
