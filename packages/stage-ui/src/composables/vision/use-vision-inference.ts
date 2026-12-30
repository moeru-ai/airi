import type { Conversation } from '@proj-airi/core-agent'
import type { GenerationProvider } from '@proj-airi/provider-inference'

import type { VisionWorkloadId } from './use-vision-workloads'

import { errorMessageFrom } from '@moeru/std'
import { DEFAULT_CONCURRENT_VISION_READS } from '@proj-airi/provider-inference'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { storeToRefs } from 'pinia'
import { ref, watch } from 'vue'

import { OFFICIAL_CHAT_MODEL_ID, OFFICIAL_VISION_PROVIDER_ID } from '../../libs/providers/providers/official/constants'
import { useLLM } from '../../stores/ai/chat-llm/llm'
import { reportActivity, useVisionActivityStore, useVisionStore } from '../../stores/modules/vision'
import { useProviderStore } from '../../stores/providers/provider'
import { getVisionWorkload } from './use-vision-workloads'
import { VisionReadQueue } from './vision-read-queue'

export interface VisionInferenceInput {
  imageDataUrl: string
  workloadId: VisionWorkloadId
  promptOverride?: string
  /** Cancels this read when its owning chat turn ends. */
  abortSignal?: AbortSignal
  /** Background chat supplies its character's vision selection. Other callers use the current module settings. */
  selection?: { provider: string, model: string }
}

// TODO: this should be configurable
const VISION_INFERENCE_TIMEOUT_MS = 60_000

/** The read queue of this window, shared by attachments, tool images, and the screen ticker. */
const visionReadQueue = new VisionReadQueue()

function parseDataUrl(dataUrl: string) {
  if (!dataUrl.startsWith('data:'))
    return { mimeType: 'image/png', base64: dataUrl, url: dataUrl }

  const [, meta, data] = dataUrl.match(/^data:([^,]+),(.*)$/) || []
  const mimeType = meta?.split(';')[0] || 'image/png'
  const base64 = meta?.includes('base64') ? data : btoa(data)
  return {
    mimeType,
    base64,
    url: `data:${mimeType};base64,${base64}`,
  }
}

export function useVisionInference() {
  const llmStore = useLLM()
  const providersStore = useProviderStore()
  const visionStore = useVisionStore()
  const activityStore = useVisionActivityStore()
  const { activeProvider, activeModel, ollamaThinkingEnabled } = storeToRefs(visionStore)

  const lastText = ref('')

  /** Reads one image with the given vision provider and returns the trimmed text. */
  async function describeImage(providerId: string, modelId: string, input: VisionInferenceInput) {
    const thinking = ollamaThinkingEnabled.value
    const provider = await providersStore.getChatProviderInstance(providerId)
    input.abortSignal?.throwIfAborted()
    const workload = getVisionWorkload(input.workloadId)
    const prompt = input.promptOverride ?? workload.prompt
    const { url } = parseDataUrl(input.imageDataUrl)
    const visionProvider: GenerationProvider = providerId === 'vision-ollama'
      ? {
          generation(model) {
            const request = provider.generation(model)
            if (request.protocol !== 'chat-completions')
              return request
            return { ...request, config: { ...request.config, think: thinking } }
          },
        }
      : provider

    const context: Conversation = { turns: [{
      id: 'vision-input',
      type: 'user',
      content: [{ type: 'text', text: prompt }, { type: 'image', url }],
    }] }

    let buffer = ''
    const abortController = new AbortController()
    const timeoutHandle = setTimeout(() => {
      abortController.abort(new Error(`Vision inference timed out after ${VISION_INFERENCE_TIMEOUT_MS}ms`))
    }, VISION_INFERENCE_TIMEOUT_MS)

    try {
      await llmStore.stream(modelId, visionProvider, context, {
        // A frame description calls no tools. The chat tool list only costs context,
        // and a provider without tool calling rejects it.
        supportsTools: false,
        abortSignal: input.abortSignal ? AbortSignal.any([input.abortSignal, abortController.signal]) : abortController.signal,
        onStreamEvent: (event) => {
          if (event.type === 'text-delta') {
            buffer += event.text
          }
        },
      })
    }
    catch (error) {
      if (abortController.signal.aborted) {
        throw abortController.signal.reason instanceof Error
          ? abortController.signal.reason
          : new Error(`Vision inference timed out after ${VISION_INFERENCE_TIMEOUT_MS}ms`)
      }
      throw error
    }
    finally {
      clearTimeout(timeoutHandle)
    }

    return buffer.trim()
  }

  async function runVisionInference(input: VisionInferenceInput) {
    if (!visionStore.enabled)
      throw new DOMException('Vision is disabled', 'AbortError')

    const cancellation = new AbortController()
    const stop = watch(() => visionStore.enabled, (enabled) => {
      if (!enabled)
        cancellation.abort(new DOMException('Vision is disabled', 'AbortError'))
    }, { flush: 'sync' })
    const signal = AbortSignal.any([cancellation.signal, ...(input.abortSignal ? [input.abortSignal] : [])])
    try {
      return await readImage({ ...input, abortSignal: signal })
    }
    finally {
      stop()
    }
  }

  async function readImage(input: VisionInferenceInput) {
    const managed = isCustomProvidersDisabled()
    const providerId = managed ? OFFICIAL_VISION_PROVIDER_ID : input.selection?.provider ?? activeProvider.value
    const modelId = managed ? OFFICIAL_CHAT_MODEL_ID : input.selection?.model ?? activeModel.value
    if (!providerId || !modelId)
      throw new Error('Vision provider/model not configured')

    const concurrentReads = providersStore.findProviderDefinition(providerId)?.capabilities?.vision?.concurrentReads
    const release = await visionReadQueue.acquire(providerId, concurrentReads ?? DEFAULT_CONCURRENT_VISION_READS, input.abortSignal)
    const startedAt = Date.now()
    // Every started read counts, including a failure before the request, such
    // as a provider that cannot start. A read that its caller cancels does not.
    function recordInference(result: { text: string } | { error: string }) {
      reportActivity(activityStore.recordInference({
        at: Date.now(),
        provider: providerId,
        model: modelId,
        durationMs: Date.now() - startedAt,
        // A screen share ends independently of the activity log. Keep only counts and timing there.
        ...(managed && input.workloadId.startsWith('screen:')
          ? ('error' in result ? { error: 'Screen read failed' } : {})
          : result),
      }))
    }

    try {
      const text = await describeImage(providerId, modelId, input)
      input.abortSignal?.throwIfAborted()
      lastText.value = text
    }
    catch (error) {
      if (!input.abortSignal?.aborted)
        recordInference({ error: errorMessageFrom(error) ?? 'Unknown error' })
      throw error
    }
    finally {
      release()
    }

    recordInference({ text: lastText.value })
    return lastText.value
  }

  return {
    lastText,
    runVisionInference,
  }
}
