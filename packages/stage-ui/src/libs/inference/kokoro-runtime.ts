import type { ProgressInfo } from '@xsai-transformers/shared/types'

import type { Voice, VoiceKey } from '../../workers/kokoro/types'
import type { KokoroAdapter } from './adapters/kokoro'
import type { ProgressPayload } from './protocol'

import { getCachedWebGPUCapabilities } from '@proj-airi/stage-shared/webgpu'

import { KOKORO_MODELS } from '../../workers/kokoro/constants'
import { getKokoroAdapter } from './adapters/kokoro'
import { InferenceAbortError, throwIfAborted } from './protocol'

export interface KokoroLoadOptions {
  onProgress?: (progress: ProgressInfo) => void
  signal?: AbortSignal
}

export interface KokoroVoiceEntry {
  id: string
  name: string
  language: {
    code: string
    title: string
  }
  gender: string
}

interface ProgressSubscriber {
  callback: (progress: ProgressInfo) => void
}

interface PendingKokoroLoad {
  modelId: string
  promise: Promise<void>
  abortController: AbortController | null
  activeWaiters: number
  progressSubscribers: Set<ProgressSubscriber>
}

interface ResolvedKokoroModel {
  quantization: string
  platform: string
}

const languageByCode: Record<string, { code: string, title: string }> = {
  'en-us': { code: 'en-US', title: 'English (US)' },
  'en-gb': { code: 'en-GB', title: 'English (UK)' },
  'ja': { code: 'ja', title: 'Japanese' },
  'zh-cn': { code: 'zh-CN', title: 'Chinese (Mandarin)' },
  'es': { code: 'es', title: 'Spanish' },
  'fr': { code: 'fr', title: 'French' },
  'hi': { code: 'hi', title: 'Hindi' },
  'it': { code: 'it', title: 'Italian' },
  'pt-br': { code: 'pt-BR', title: 'Portuguese (Brazil)' },
}

// Per-adapter runtime state. Pinning a fallback to the exact manifest reference
// from a runtime load invalidates the record if an external call loads directly
// on the adapter.
const loadedModelRecords = new WeakMap<KokoroAdapter, { modelId: string, manifest: KokoroAdapter['manifest'] }>()
const pendingLoads = new WeakMap<KokoroAdapter, PendingKokoroLoad>()

function toAbortError(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error)
    return reason
  return new InferenceAbortError(typeof reason === 'string' ? reason : undefined)
}

function toProgressInfo(progress: ProgressPayload): ProgressInfo {
  return {
    name: progress.file ?? '',
    file: progress.file ?? '',
    progress: progress.percent >= 0 ? progress.percent : 0,
    status: 'progress',
    loaded: progress.loaded ?? 0,
    total: progress.total ?? 0,
  }
}

function normalizeKokoroVoice(id: string, voice: Voice): KokoroVoiceEntry {
  const languageCode = voice.language.toLowerCase()
  const language = languageByCode[languageCode] ?? { code: languageCode, title: voice.language }
  return {
    id,
    name: `${voice.name} (${voice.gender}, ${language.title.split('(')[0].trim()})`,
    language,
    gender: voice.gender.toLowerCase(),
  }
}

function resolveKokoroModel(modelId: string): ResolvedKokoroModel {
  const model = KOKORO_MODELS.find(item => item.id === modelId)
  if (!model)
    throw new Error(`Invalid model: ${modelId}. Must be one of: ${KOKORO_MODELS.map(item => item.id).join(', ')}`)

  const capabilities = getCachedWebGPUCapabilities()
  const webGpuSupported = capabilities?.supported ?? (typeof navigator !== 'undefined' && Boolean(navigator.gpu))
  if (model.platform === 'webgpu' && !webGpuSupported)
    throw new Error('WebGPU is required for this model but is not available in your browser')

  return model
}

function isLoadedModelMatching(
  adapter: KokoroAdapter,
  modelId: string,
  model: ResolvedKokoroModel,
): boolean {
  if (adapter.state !== 'ready' && adapter.state !== 'running') {
    loadedModelRecords.delete(adapter)
    return false
  }

  const manifest = adapter.manifest
  if (!manifest || manifest.quantization !== model.quantization)
    return false

  if (manifest.device === model.platform)
    return true

  const loaded = loadedModelRecords.get(adapter)
  return loaded?.modelId === modelId && loaded.manifest === manifest
}

function awaitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal)
    return promise

  if (signal.aborted)
    return Promise.reject(toAbortError(signal))

  return new Promise<void>((resolve, reject) => {
    function onAbort(): void {
      cleanup()
      reject(toAbortError(signal!))
    }

    function cleanup(): void {
      signal!.removeEventListener('abort', onAbort)
    }

    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      () => {
        cleanup()
        resolve()
      },
      (error) => {
        cleanup()
        reject(error)
      },
    )
  })
}

async function waitForSharedLoad(
  entry: PendingKokoroLoad,
  options?: KokoroLoadOptions,
  registeredSubscriber?: ProgressSubscriber | null,
): Promise<void> {
  throwIfAborted(options?.signal)

  entry.activeWaiters++
  const subscriber = registeredSubscriber !== undefined
    ? registeredSubscriber
    : (options?.onProgress ? { callback: options.onProgress } : null)
  if (subscriber && registeredSubscriber === undefined)
    entry.progressSubscribers.add(subscriber)

  try {
    await awaitWithSignal(entry.promise, options?.signal)
  }
  finally {
    if (subscriber)
      entry.progressSubscribers.delete(subscriber)
    entry.activeWaiters--
    // Cancel the underlying adapter load only after the last active waiter leaves.
    if (entry.activeWaiters === 0 && options?.signal?.aborted && entry.abortController && !entry.abortController.signal.aborted)
      entry.abortController.abort(options.signal.reason)
  }
}

function startAdapterLoad(
  adapter: KokoroAdapter,
  modelId: string,
  model: ResolvedKokoroModel,
  options?: KokoroLoadOptions,
): { entry: PendingKokoroLoad, subscriber: ProgressSubscriber | null } {
  const abortController = options?.signal ? new AbortController() : null
  const subscriber: ProgressSubscriber | null = options?.onProgress
    ? { callback: options.onProgress }
    : null
  const progressSubscribers = new Set<ProgressSubscriber>(subscriber ? [subscriber] : [])

  const entry: PendingKokoroLoad = {
    modelId,
    promise: Promise.resolve(),
    abortController,
    activeWaiters: 0,
    progressSubscribers,
  }

  // Register before invoking adapter.loadModel so synchronous throws still clean up in finally.
  pendingLoads.set(adapter, entry)

  const onProgress = options?.onProgress
    ? (progress: ProgressPayload) => {
        const info = toProgressInfo(progress)
        for (const item of progressSubscribers)
          item.callback(info)
      }
    : undefined

  let adapterOptions: Parameters<KokoroAdapter['loadModel']>[2]
  if (onProgress && abortController)
    adapterOptions = { onProgress, signal: abortController.signal }
  else if (onProgress)
    adapterOptions = { onProgress }
  else if (abortController)
    adapterOptions = { signal: abortController.signal }

  entry.promise = (async () => {
    try {
      if (adapterOptions)
        await adapter.loadModel(model.quantization, model.platform, adapterOptions)
      else
        await adapter.loadModel(model.quantization, model.platform)

      loadedModelRecords.set(adapter, { modelId, manifest: adapter.manifest })
    }
    finally {
      if (pendingLoads.get(adapter) === entry)
        pendingLoads.delete(adapter)
    }
  })()

  // Prevent unhandled rejections if every waiter aborts before the adapter settles.
  void entry.promise.catch(() => {})

  return { entry, subscriber }
}

async function ensureKokoroModelReady(
  adapter: KokoroAdapter,
  modelId: string,
  model: ResolvedKokoroModel,
  options?: KokoroLoadOptions,
): Promise<void> {
  throwIfAborted(options?.signal)

  // Re-read pendingLoads after each wait so callers switching to the same model share one load.
  let pending = pendingLoads.get(adapter)
  while (pending) {
    const canJoin = pending.modelId === modelId && !pending.abortController?.signal.aborted
    if (canJoin)
      await waitForSharedLoad(pending, options)
    else
      await awaitWithSignal(pending.promise.catch(() => {}), options?.signal)

    if (isLoadedModelMatching(adapter, modelId, model))
      return

    const settled = pending
    pending = pendingLoads.get(adapter)
    if (pending === settled)
      break
  }

  throwIfAborted(options?.signal)
  if (isLoadedModelMatching(adapter, modelId, model))
    return

  const { entry, subscriber } = startAdapterLoad(adapter, modelId, model, options)
  await waitForSharedLoad(entry, options, subscriber)
}

/**
 * Ensures the requested Kokoro model is loaded on the shared adapter.
 * Deduplicates concurrent callers, preserves manifest-pinned fallbacks, and isolates caller aborts.
 */
export async function loadKokoroModel(modelId: string, options?: KokoroLoadOptions): Promise<void> {
  throwIfAborted(options?.signal)
  const model = resolveKokoroModel(modelId)
  const adapter = await getKokoroAdapter()
  await ensureKokoroModelReady(adapter, modelId, model, options)
}

/**
 * Ensures the requested Kokoro model is ready, checks that the voice exists, and returns WAV audio.
 */
export async function synthesizeKokoroSpeech(
  modelId: string,
  text: string,
  voice: string,
): Promise<ArrayBuffer> {
  const model = resolveKokoroModel(modelId)
  const adapter = await getKokoroAdapter()
  await ensureKokoroModelReady(adapter, modelId, model)
  if (!(voice in adapter.getVoices()))
    throw new Error(`Unknown Kokoro voice: ${voice}`)
  return adapter.generate(text, voice as VoiceKey)
}

/**
 * Ensures the requested Kokoro model is ready and returns normalized voice entries.
 */
export async function listKokoroVoices(modelId: string): Promise<KokoroVoiceEntry[]> {
  const model = resolveKokoroModel(modelId)
  const adapter = await getKokoroAdapter()
  await ensureKokoroModelReady(adapter, modelId, model)
  return Object.entries(adapter.getVoices()).map(([id, voice]) => normalizeKokoroVoice(id, voice))
}
