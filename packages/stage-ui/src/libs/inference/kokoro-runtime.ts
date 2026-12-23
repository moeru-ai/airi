import type { ProgressInfo } from '@xsai-transformers/shared/types'

import type { KokoroModel } from '../../workers/kokoro/constants'
import type { Voice, VoiceKey } from '../../workers/kokoro/types'
import type { KokoroAdapter } from './adapters/kokoro'
import type { ProgressPayload } from './protocol'

import { errorMessageFrom } from '@moeru/std'
import { getCachedWebGPUCapabilities } from '@proj-airi/stage-shared/webgpu'

import { KOKORO_MODELS } from '../../workers/kokoro/constants'
import { getKokoroAdapter } from './adapters/kokoro'
import { InferenceAbortError } from './protocol'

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
  settled: Promise<void>
  abortController: AbortController | null
  activeWaiters: number
  progressSubscribers: Set<ProgressSubscriber>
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

// Store the adapter manifest reference from each runtime load. If an external call
// loads directly on the adapter, the reference changes and invalidates the fallback record.
const loadedModelRecords = new WeakMap<KokoroAdapter, { modelId: string, manifest: KokoroAdapter['manifest'] }>()
const pendingLoads = new WeakMap<KokoroAdapter, PendingKokoroLoad>()
const activeGenerations = new WeakMap<KokoroAdapter, Set<Promise<void>>>()

function trackActiveGeneration(adapter: KokoroAdapter, generation: Promise<unknown>): void {
  let set = activeGenerations.get(adapter)
  if (!set) {
    set = new Set()
    activeGenerations.set(adapter, set)
  }
  const activeSet = set
  const settled = generation.then(() => {}, () => {})
  activeSet.add(settled)
  void settled.finally(() => {
    activeSet.delete(settled)
    if (activeSet.size === 0 && activeGenerations.get(adapter) === activeSet)
      activeGenerations.delete(adapter)
  })
}

function toAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error && signal.reason.name === 'AbortError')
    return signal.reason

  return new InferenceAbortError(
    errorMessageFrom(signal.reason) ?? (typeof signal.reason === 'string' ? signal.reason : undefined),
  )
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

function resolveKokoroModel(modelId: string): KokoroModel {
  const model = KOKORO_MODELS.find(item => item.id === modelId)
  if (!model)
    throw new Error(`Invalid model: ${modelId}. Must be one of: ${KOKORO_MODELS.map(item => item.id).join(', ')}`)

  if (model.platform === 'webgpu') {
    const webGpuSupported = getCachedWebGPUCapabilities()?.supported
      ?? (typeof navigator !== 'undefined' && Boolean(navigator.gpu))
    if (!webGpuSupported)
      throw new Error('WebGPU is required for this model but is not available in your browser')
  }

  return model
}

function isLoadedModelMatching(adapter: KokoroAdapter, model: KokoroModel): boolean {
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
  return loaded?.modelId === model.id && loaded.manifest === manifest
}

function awaitWithSignal(promise: Promise<void>, signal?: AbortSignal): Promise<void> {
  if (!signal)
    return promise

  if (signal.aborted)
    return Promise.reject(toAbortError(signal))

  return new Promise<void>((resolve, reject) => {
    function onAbort(): void {
      reject(toAbortError(signal!))
    }

    signal.addEventListener('abort', onAbort, { once: true })
    promise.then(
      () => {
        signal.removeEventListener('abort', onAbort)
        resolve()
      },
      (error) => {
        signal.removeEventListener('abort', onAbort)
        reject(error)
      },
    )
  })
}

async function waitForSharedLoad(
  entry: PendingKokoroLoad,
  options?: KokoroLoadOptions,
  subscriber: ProgressSubscriber | null = options?.onProgress ? { callback: options.onProgress } : null,
): Promise<void> {
  entry.activeWaiters++
  if (subscriber)
    entry.progressSubscribers.add(subscriber)

  try {
    await awaitWithSignal(entry.promise, options?.signal)
  }
  finally {
    if (subscriber)
      entry.progressSubscribers.delete(subscriber)
    entry.activeWaiters--
    if (entry.activeWaiters === 0 && options?.signal?.aborted && entry.abortController && !entry.abortController.signal.aborted)
      entry.abortController.abort(toAbortError(options.signal))
  }
}

function startAdapterLoad(
  adapter: KokoroAdapter,
  model: KokoroModel,
  options?: KokoroLoadOptions,
): Promise<void> {
  const abortController = options?.signal ? new AbortController() : null
  const subscriber: ProgressSubscriber | null = options?.onProgress
    ? { callback: options.onProgress }
    : null
  const progressSubscribers = new Set<ProgressSubscriber>(subscriber ? [subscriber] : [])

  const entry: PendingKokoroLoad = {
    modelId: model.id,
    promise: Promise.resolve(),
    settled: Promise.resolve(),
    abortController,
    activeWaiters: 0,
    progressSubscribers,
  }

  // Register entry before adapter.loadModel runs, so a synchronous throw cleans it up in finally.
  pendingLoads.set(adapter, entry)

  // Always attach the dispatcher: callers that join later may pass onProgress even when the first caller did not.
  const onProgress = (progress: ProgressPayload): void => {
    if (progressSubscribers.size === 0)
      return
    const info = toProgressInfo(progress)
    for (const item of progressSubscribers)
      item.callback(info)
  }

  const adapterOptions: Parameters<KokoroAdapter['loadModel']>[2] = abortController
    ? { onProgress, signal: abortController.signal }
    : { onProgress }

  entry.promise = (async () => {
    try {
      await adapter.loadModel(model.quantization, model.platform, adapterOptions)

      loadedModelRecords.set(adapter, { modelId: model.id, manifest: adapter.manifest })
    }
    finally {
      if (pendingLoads.get(adapter) === entry)
        pendingLoads.delete(adapter)
    }
  })()

  // Prevent unhandled rejections if every waiter aborts before the adapter settles.
  entry.settled = entry.promise.catch(() => {})

  return waitForSharedLoad(entry, options, subscriber)
}

async function ensureKokoroModelReady(
  model: KokoroModel,
  options?: KokoroLoadOptions,
): Promise<KokoroAdapter> {
  if (options?.signal?.aborted)
    throw toAbortError(options.signal)

  let adapter = await getKokoroAdapter()

  while (true) {
    const pending = pendingLoads.get(adapter)
    if (pending) {
      if (pending.modelId === model.id && !pending.abortController?.signal.aborted) {
        await waitForSharedLoad(pending, options)
        return adapter
      }

      await awaitWithSignal(pending.settled, options?.signal)
      adapter = await getKokoroAdapter()
      continue
    }

    if (options?.signal?.aborted)
      throw toAbortError(options.signal)

    if (isLoadedModelMatching(adapter, model))
      return adapter

    const generations = activeGenerations.get(adapter)
    if (generations && generations.size > 0) {
      const waitForGenerations = Promise.all(Array.from(generations)).then(() => {})
      await awaitWithSignal(waitForGenerations, options?.signal)
      adapter = await getKokoroAdapter()
      continue
    }

    await startAdapterLoad(adapter, model, options)
    return adapter
  }
}

/** Shares one in-flight load across concurrent callers, keeps runtime-recorded fallbacks, and isolates caller aborts. */
export async function loadKokoroModel(modelId: string, options?: KokoroLoadOptions): Promise<void> {
  if (options?.signal?.aborted)
    throw toAbortError(options.signal)
  const model = resolveKokoroModel(modelId)
  await ensureKokoroModelReady(model, options)
}

export async function synthesizeKokoroSpeech(
  modelId: string,
  text: string,
  voice: string,
): Promise<ArrayBuffer> {
  const model = resolveKokoroModel(modelId)
  while (true) {
    const adapter = await ensureKokoroModelReady(model)
    if (pendingLoads.has(adapter) || !isLoadedModelMatching(adapter, model))
      continue
    if (!(voice in adapter.getVoices()))
      throw new Error(`Unknown Kokoro voice: ${voice}`)
    const generation = adapter.generate(text, voice as VoiceKey)
    trackActiveGeneration(adapter, generation)
    return generation
  }
}

export async function listKokoroVoices(modelId: string): Promise<KokoroVoiceEntry[]> {
  const model = resolveKokoroModel(modelId)
  while (true) {
    const adapter = await ensureKokoroModelReady(model)
    if (pendingLoads.has(adapter) || !isLoadedModelMatching(adapter, model))
      continue
    return Object.entries(adapter.getVoices()).map(([id, voice]) => normalizeKokoroVoice(id, voice))
  }
}
