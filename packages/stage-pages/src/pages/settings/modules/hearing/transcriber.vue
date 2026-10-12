<script setup lang="ts">
import type { VoicePluginHandle } from '@proj-airi/core-agent'

import { errorMessageFrom } from '@moeru/std'
import { encodeWav } from '@proj-airi/audio/encoding'
import { LevelMeter, MicrophonePicker, RadioCardManySelect, RadioCardSimple, ScrollRow, TestDummyMarker, ThresholdMeter, TimeSeriesChart } from '@proj-airi/stage-ui/components'
import { useHearingPlaygroundSegments } from '@proj-airi/stage-ui/composables'
import { useVoiceController } from '@proj-airi/stage-ui/composables/audio/voice-controller'
import { hearingProviderViewContextKey } from '@proj-airi/stage-ui/libs'
import { createVoiceActivityPlugin } from '@proj-airi/stage-ui/libs/voice/voice-activity-plugin'
import { CONFIDENCE_THRESHOLD_DISABLED, useHearingStore } from '@proj-airi/stage-ui/stores/modules/hearing'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { SileroVad } from '@proj-airi/stage-ui/workers/vad/silero-vad'
import { Alert, Button, FieldCheckbox, FieldInput, FieldRange, SettingsCard } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed, defineAsyncComponent, onMounted, onUnmounted, provide, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import HearingPlaygroundTranscripts from '../components/hearing-playground-transcripts.vue'

import { moduleModelSearchKey, moduleProviderSearchKey } from '../module-model-search'

const { t } = useI18n()

const hearingStore = useHearingStore()
const selectedProvider = computed({
  get: () => hearingStore.enabled ? hearingStore.activeTranscriptionProvider : '',
  set: (provider: string) => {
    hearingStore.enabled = !!provider
    if (provider)
      hearingStore.activeTranscriptionProvider = provider
  },
})
const {
  activeTranscriptionProvider,
  activeTranscriptionModel,
  providerModels,
  activeProviderModelError,
  isLoadingActiveProviderModels,
  supportsModelListing,
  transcriptionModelSearchQuery,
  activeCustomModelName,
  confidenceThreshold,
  verboseJsonNotSupported,
} = storeToRefs(hearingStore)
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { moduleTranscriptionProvidersMetadata } = storeToRefs(providersStore)

const settingsAudioDeviceStore = useSettingsAudioDevice()
const { audioInputOptions, permission, selectedAudioInput } = storeToRefs(settingsAudioDeviceStore)
const supportsStreamInput = computed(() => providersStore.getTranscriptionFeatures(activeTranscriptionProvider.value).supportsStreamInput)
const error = shallowRef('')
const isMonitoring = shallowRef(false)
let shouldRestartMonitoringAfterProviderChange = false
// Tracks the owner of activeTranscriptionModel while provider model requests are pending.
let activeModelProvider = activeTranscriptionProvider.value
const activeProviderConfig = computed(() => {
  if (!activeTranscriptionProvider.value)
    return undefined
  return providerStore.providers[activeTranscriptionProvider.value]?.config
})
const activeProviderHearingView = computed(() => {
  const loadView = providersStore.findProviderDefinition(activeTranscriptionProvider.value)?.views?.hearing
  return loadView ? defineAsyncComponent(loadView) : undefined
})

const {
  current: currentTranscription,
  segments: playgroundSegments,
  replaceStreamingText,
  finishStreaming,
  startRecording,
  finishRecording,
  finishError,
  clear: clearPlaygroundSegments,
} = useHearingPlaygroundSegments()

const useVADThreshold = shallowRef(0.6) // 0.1 - 0.9
const useVolumeThreshold = shallowRef(10) // 1 - 80
const useVADMinSilenceDurationMs = shallowRef(800)
const useVADModel = shallowRef(true) // Toggle between VAD and volume-based detection
const usesOpenRouterTranscription = computed(() => activeTranscriptionProvider.value === 'openrouter-audio-transcription')

function formatVADThreshold(value: number) {
  return value.toFixed(2)
}

const isSpeechProb = shallowRef(0)
const isSpeechHistory = shallowRef<number[]>([])
const volumeLevel = shallowRef(0)
const loadedVAD = shallowRef(false)
const loadingVAD = shallowRef(false)
const vadModelError = shallowRef('')
/** A WAV preview per input, encoded from a copy of the PCM that the provider receives. */
const recordings = new Map<string, Promise<ReturnType<typeof startRecording> | undefined>>()
let listening: VoicePluginHandle | undefined
let monitoringStartup: AbortController | undefined
const { controller, state: inputState, snapshot, error: transcriptionPipelineError } = useVoiceController({
  transcriber: ({ inputId: id }) => {
    const transcriber = hearingStore.createTranscriber()
    return { transcribe: (request) => {
      const [audio, preview] = request.audio.tee()
      recordings.set(id, encodeWav(preview, { sampleRate: 16000, channels: 1 }, request.signal).then(startRecording, () => undefined))
      return transcriber.transcribe({ ...request, audio })
    } }
  },
  submit: async (submission) => {
    const recording = await recordings.get(submission.submissionId)
    if (recording)
      finishRecording(recording, submission.text)
    else
      finishStreaming(submission.text)
    recordings.delete(submission.submissionId)
    error.value = ''
    return { status: 'drafted', draftId: submission.submissionId }
  },
})
controller.onInput((attempt) => {
  void attempt.done.then(async (outcome) => {
    const recording = await recordings.get(attempt.id)
    if (outcome.status === 'failed')
      finishError(recording, errorMessageFrom(outcome.error) ?? 'Transcription failed')
    recordings.delete(attempt.id)
  })
})
watch(snapshot, value => replaceStreamingText(value?.corrected.text ?? ''))
const isSpeech = computed(() => inputState.value?.phase === 'capturing')
const isSpeechVolume = isSpeech

async function setupAudioMonitoring() {
  if (!hearingStore.enabled)
    return
  const stopped = stopAudioMonitoring()
  const startup = new AbortController()
  monitoringStartup = startup
  isMonitoring.value = true
  try {
    await stopped
    if (startup.signal.aborted)
      return
    // Surface a denied or missing microphone before the detector starts. The plugin then subscribes by itself.
    if (!await settingsAudioDeviceStore.askPermission())
      throw new Error(settingsAudioDeviceStore.error || 'Microphone access was denied')
    if (startup.signal.aborted)
      return
    const model = useVADModel.value ? new SileroVad() : undefined
    loadingVAD.value = !!model
    loadedVAD.value = false
    const policy = createVoiceActivityPlugin({
      target: () => ({ sessionId: 'hearing-preview', interruptTurns: [] }),
      get threshold() { return model ? useVADThreshold.value : 0.5 },
      get silenceMs() { return useVADMinSilenceDurationMs.value },
      detect: async (window, signal) => {
        let square = 0
        for (const sample of window.channels[0])
          square += sample * sample
        volumeLevel.value = Math.min(100, Math.sqrt(square / window.channels[0].length) * 300)
        const score = model ? await model.score(window, signal) : Number(volumeLevel.value > useVolumeThreshold.value)
        signal.throwIfAborted()
        loadingVAD.value = false
        loadedVAD.value = !!model
        isSpeechProb.value = score
        isSpeechHistory.value = [...isSpeechHistory.value.slice(-49), score]
        return score
      },
    })
    listening = controller.use({ ...policy, setup(scope) {
      policy.setup(scope)
      scope.onDispose(() => model?.close())
      return undefined
    } }, { grants: ['input-control', 'cancel-input'], onError: (event) => {
      vadModelError.value = errorMessageFrom(event.error) ?? 'Speech detection failed'
      error.value = vadModelError.value
    } })
    error.value = ''
  }
  catch (cause) {
    if (startup.signal.aborted)
      return
    error.value = errorMessageFrom(cause) ?? t('settings.pages.modules.hearing.sections.section.playground.transcription-failed')
    await stopAudioMonitoring()
  }
}

async function stopAudioMonitoring() {
  monitoringStartup?.abort('Monitoring replaced or stopped')
  monitoringStartup = undefined
  isMonitoring.value = false
  const previous = listening
  listening = undefined
  controller.activeInput?.cancel('Hearing preview stopped')
  await previous?.dispose()
}

// Monitoring toggle
async function toggleMonitoring() {
  shouldRestartMonitoringAfterProviderChange = false

  if (!isMonitoring.value) {
    await setupAudioMonitoring()
  }
  else {
    isMonitoring.value = false
    try {
      await stopAudioMonitoring()
    }
    catch (cause) {
      error.value = errorMessageFrom(cause) ?? t('settings.pages.modules.hearing.sections.section.playground.transcription-failed')
    }
  }
}

// Speaking indicator with enhanced VAD visualization
const speakingIndicatorClass = computed(() => {
  if (!useVADModel.value || !loadedVAD.value) {
    // Volume-based: simple green/white
    return isSpeechVolume.value
      ? 'bg-green-500 shadow-lg shadow-green-500/50'
      : 'bg-white dark:bg-neutral-900 border-2 border-neutral-300 dark:border-neutral-600'
  }

  // VAD-based: color intensity based on probability
  const prob = isSpeechProb.value
  const threshold = useVADThreshold.value

  if (prob > threshold) {
    // Speaking: green (could add intensity in future)
    return `bg-green-500 shadow-lg shadow-green-500/50`
  }
  else if (prob > threshold * 0.5) {
    // Close to threshold: yellow
    return 'bg-yellow-500 shadow-lg shadow-yellow-500/30'
  }
  else {
    // Low probability: neutral
    return 'bg-white dark:bg-neutral-900 border-2 border-neutral-300 dark:border-neutral-600'
  }
})

function updateCustomModelName(value: string | undefined) {
  const modelValue = value || ''
  activeCustomModelName.value = modelValue
  activeTranscriptionModel.value = modelValue
}

async function updateActiveProviderConfig(patch: Record<string, unknown>) {
  const providerId = activeTranscriptionProvider.value
  if (!providerId)
    throw new Error('No transcription Provider is active.')

  const shouldRestartMonitoring = isMonitoring.value

  try {
    await providersStore.initializeProvider(providerId)
    const provider = providerStore.getProvider(providerId)
    if (!provider)
      throw new Error('The transcription Provider configuration is unavailable.')

    const update = providerStore.updateProviderConfig(
      providerId,
      { ...provider.config, ...patch },
      'configured',
    )

    if (shouldRestartMonitoring) {
      isMonitoring.value = false
      await stopAudioMonitoring()
    }

    await update
    await providersStore.disposeProviderInstance(providerId)
    clearPlaygroundSegments()

    // The selected Provider can change while a remote configuration save is pending.
    // Only restart the monitoring session for the Provider that requested the save.
    if (shouldRestartMonitoring && activeTranscriptionProvider.value === providerId)
      await setupAudioMonitoring()
  }
  catch (cause) {
    error.value = errorMessageFrom(cause) ?? t('settings.pages.providers.catalog.edit.config.save-error')
    throw cause
  }
}

provide(hearingProviderViewContextKey, {
  providerConfig: activeProviderConfig,
  updateProviderConfig: updateActiveProviderConfig,
})

// Sync OpenAI Compatible model from provider config
function syncOpenAICompatibleSettings() {
  if (!hearingStore.enabled || activeTranscriptionProvider.value !== 'openai-compatible-audio-transcription')
    return

  const providerConfig = providerStore.getProviderConfig(activeTranscriptionProvider.value)
  // Always sync model from provider config (override any existing value from previous provider)
  if (providerConfig?.model) {
    activeTranscriptionModel.value = providerConfig.model as string
    updateCustomModelName(providerConfig.model as string)
  }
  else {
    // If no model in provider config, use default
    const defaultModel = 'whisper-1'
    activeTranscriptionModel.value = defaultModel
    updateCustomModelName(defaultModel)
  }
}

watch([selectedAudioInput, useVADModel], async () => {
  if (!isMonitoring.value)
    return

  await setupAudioMonitoring()
})

watch(selectedProvider, async (provider, _previousProvider, onCleanup) => {
  let isCurrentProviderChange = true
  onCleanup(() => {
    isCurrentProviderChange = false
  })

  if (isMonitoring.value)
    shouldRestartMonitoringAfterProviderChange = true

  if (isMonitoring.value) {
    isMonitoring.value = false
    await stopAudioMonitoring()
    if (!isCurrentProviderChange)
      return
  }

  clearPlaygroundSegments()
  error.value = ''
  vadModelError.value = ''

  if (activeModelProvider && activeModelProvider !== provider)
    hearingStore.saveProviderModel(activeModelProvider, activeTranscriptionModel.value)

  if (!provider) {
    activeModelProvider = ''
    activeTranscriptionModel.value = ''
    activeCustomModelName.value = ''
    shouldRestartMonitoringAfterProviderChange = false
    return
  }

  if (activeModelProvider !== provider) {
    const savedModel = hearingStore.getSavedProviderModel(provider)
    activeTranscriptionModel.value = savedModel ?? ''
    activeCustomModelName.value = savedModel ?? ''
    activeModelProvider = provider
  }

  await hearingStore.loadModelsForProvider(provider)
  if (!isCurrentProviderChange)
    return

  syncOpenAICompatibleSettings()

  const models = providerModels.value
  if (models.length > 0 && !activeTranscriptionModel.value) {
    activeTranscriptionModel.value = models[0].id
    activeCustomModelName.value = models[0].id
  }

  if (isCurrentProviderChange && shouldRestartMonitoringAfterProviderChange) {
    shouldRestartMonitoringAfterProviderChange = false
    await setupAudioMonitoring()
  }
}, { immediate: true })

// Opening this page does not request microphone permission. Monitoring requests it when the user starts it.
onMounted(() => {
  syncOpenAICompatibleSettings()
})

onUnmounted(() => {
  void stopAudioMonitoring().catch(cause => console.warn('[Hearing Module] Failed to stop playground monitoring:', cause))
})
</script>

<template>
  <div :class="['flex flex-col gap-6 md:flex-row']">
    <SettingsCard :class="['md:w-[40%]']">
      <FieldCheckbox v-model="hearingStore.enabled" :label="t('settings.pages.modules.hearing.title')" />
      <div :class="['flex flex-col gap-4']">
        <MicrophonePicker
          v-model="selectedAudioInput"
          :label="t('settings.pages.modules.hearing.sections.section.input-device.label')"
          :description="t('settings.pages.modules.hearing.sections.section.input-device.playground-description')"
          :options="audioInputOptions"
          :placeholder="t('settings.pages.modules.hearing.sections.section.input-device.placeholder')"
          :permission="permission"
          :request-access="settingsAudioDeviceStore.askPermission"
        />

        <div :class="['flex flex-col gap-4']">
          <div>
            <h2 :class="['text-lg text-neutral-500 md:text-2xl dark:text-neutral-500']">
              {{ t('settings.pages.providers.title') }}
            </h2>
            <div :class="['text-neutral-400 dark:text-neutral-400']">
              <span>{{ t('settings.pages.modules.hearing.sections.section.provider-selection.description') }}</span>
            </div>
          </div>
          <div :class="['max-w-full']">
            <ScrollRow
              as="fieldset"
              role="radiogroup"
            >
              <RadioCardSimple
                id="hearing-none"
                v-model="selectedProvider"
                name="provider"
                value=""
                :title="t('settings.pages.modules.availability.none')"
              />
              <RadioCardSimple
                v-for="metadata in moduleTranscriptionProvidersMetadata"
                :id="metadata.id"
                :key="metadata.id"
                v-model="selectedProvider"
                :data-settings-search="moduleProviderSearchKey('transcription', metadata.id)"
                name="provider"
                :value="metadata.id"
                :title="metadata.localizedName || 'Unknown'"
                :description="metadata.localizedDescription"
              />
              <RouterLink
                to="/settings/providers#transcription"
                :class="[
                  'relative min-w-50 w-fit flex flex-col items-center justify-center rounded-xl p-4',
                  'border-2 border-solid border-neutral-100 bg-white dark:border-neutral-900 dark:bg-neutral-900/20',
                  'hover:bg-neutral-50 dark:hover:bg-neutral-900/50',
                  'transition-all duration-200 ease-in-out',
                ]"
              >
                <div :class="['i-solar:add-circle-line-duotone text-2xl text-neutral-500 dark:text-neutral-500']" />
                <div
                  :class="['absolute inset-0 z--1 bg-dotted-neutral-200/80 dark:bg-dotted-neutral-700/50']"
                  style="background-size: 10px 10px; mask-image: linear-gradient(165deg, white 30%, transparent 50%);"
                />
              </RouterLink>
            </ScrollRow>
            <div v-if="moduleTranscriptionProvidersMetadata.length === 0">
              <RouterLink
                to="/settings/providers"
                :class="[
                  'flex items-center gap-3 rounded-lg p-4',
                  'bg-neutral-50 dark:bg-neutral-800',
                  'transition-colors duration-200 ease-in-out',
                ]"
              >
                <div :class="['i-solar:warning-circle-line-duotone text-2xl text-amber-500 dark:text-amber-400']" />
                <div :class="['flex flex-col']">
                  <span :class="['font-medium']">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_providers_configured_title') }}</span>
                  <span :class="['text-sm text-neutral-400 dark:text-neutral-500']">{{ t('settings.pages.modules.hearing.sections.section.provider-selection.no_providers_configured_description') }}</span>
                </div>
                <div :class="['i-solar:arrow-right-line-duotone ml-auto text-xl text-neutral-400 dark:text-neutral-500']" />
              </RouterLink>
            </div>
          </div>
        </div>

        <component
          :is="activeProviderHearingView"
          v-if="hearingStore.enabled && activeProviderHearingView"
        />

        <!-- Model selection section -->
        <div v-if="selectedProvider">
          <div :class="['flex flex-col gap-4']">
            <div>
              <h2 :class="['text-lg text-neutral-500 md:text-2xl dark:text-neutral-400']">
                {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title') }}
              </h2>
              <div :class="['flex flex-col items-start gap-1 text-neutral-400 md:flex-row md:items-center md:justify-between dark:text-neutral-400']">
                <span v-if="supportsModelListing && providerModels.length > 0">
                  {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.subtitle') }}
                </span>
                <span v-else>
                  {{ t('settings.pages.modules.hearing.sections.section.provider-selection.manual_model_description') }}
                </span>
                <span v-if="activeTranscriptionModel" :class="['text-sm text-neutral-400 font-medium dark:text-neutral-400']">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.current_model_label') }} {{ providerModels.find(model => model.id === activeTranscriptionModel)?.name ?? activeTranscriptionModel }}</span>
              </div>
            </div>

            <!-- Loading state -->
            <div v-if="isLoadingActiveProviderModels && supportsModelListing" :class="['flex items-center justify-center py-4']">
              <div :class="['mr-2 animate-spin']">
                <div :class="['i-solar:spinner-line-duotone text-xl']" />
              </div>
              <span>{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.loading') }}</span>
            </div>

            <!-- Error state -->
            <Alert
              v-else-if="activeProviderModelError && supportsModelListing"
              tone="danger"
              :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.error')"
            >
              <pre :class="['whitespace-pre-wrap break-all']">{{ String(activeProviderModelError) }}</pre>
            </Alert>

            <!-- Manual input for providers without model listing or when no models are available -->
            <div
              v-else-if="!usesOpenRouterTranscription && (!supportsModelListing || (activeTranscriptionProvider === 'openai-compatible-audio-transcription' && providerModels.length === 0 && !isLoadingActiveProviderModels))"
              :class="['mt-2']"
            >
              <FieldInput
                :model-value="activeTranscriptionModel || activeCustomModelName || ''"
                placeholder="whisper-1"
                @update:model-value="updateCustomModelName"
              />
            </div>

            <!-- No models available (for other providers with model listing but no models) -->
            <Alert
              v-else-if="!usesOpenRouterTranscription && providerModels.length === 0 && !isLoadingActiveProviderModels && supportsModelListing"
              tone="warning"
              :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_models')"
            >
              {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_models_description') }}
            </Alert>

            <!-- Using the new RadioCardManySelect component for providers with models -->
            <template v-if="providerModels.length > 0 && supportsModelListing">
              <RadioCardManySelect
                v-model="activeTranscriptionModel"
                v-model:search-query="transcriptionModelSearchQuery"
                :items="providerModels"
                :search-key-of="model => moduleModelSearchKey('transcription', activeTranscriptionProvider, model.id)"
                :searchable="true"
                :search-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_placeholder')"
                :search-no-results-title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results')"
                :search-no-results-description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results_description', { query: transcriptionModelSearchQuery })"
                :search-results-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_results', { count: '{count}', total: '{total}' })"
                :custom-input-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.custom_model_placeholder')"
                :allow-custom="usesOpenRouterTranscription"
                :expand-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.expand')"
                :collapse-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.collapse')"
                expanded-class="mb-12"
                @update:custom-value="updateCustomModelName"
              />
            </template>
            <FieldInput
              v-if="usesOpenRouterTranscription"
              :model-value="activeTranscriptionModel || activeCustomModelName || ''"
              :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.model_id_label')"
              :placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.custom_model_placeholder')"
              @update:model-value="updateCustomModelName"
            />
          </div>
        </div>

        <!-- Confidence threshold (only for non-streaming providers) -->
        <div v-if="hearingStore.enabled && !supportsStreamInput" :class="['border-t border-neutral-200 pt-4 dark:border-neutral-700']">
          <div :class="['mb-4']">
            <h2 :class="['text-lg text-neutral-500 md:text-2xl dark:text-neutral-500']">
              {{ t('settings.pages.modules.hearing.sections.section.confidence-threshold.title') }}
            </h2>
            <div :class="['text-neutral-400 dark:text-neutral-400']">
              {{ t('settings.pages.modules.hearing.sections.section.confidence-threshold.description') }}
            </div>
          </div>
          <FieldRange
            v-model="confidenceThreshold"
            :min="CONFIDENCE_THRESHOLD_DISABLED"
            :max="0"
            :step="0.1"
            :format-value="value => value <= CONFIDENCE_THRESHOLD_DISABLED ? t('settings.pages.modules.hearing.sections.section.confidence-threshold.disabled') : value.toFixed(1)"
          />
          <div v-if="confidenceThreshold > CONFIDENCE_THRESHOLD_DISABLED" :class="['mt-2 text-xs text-neutral-400 dark:text-neutral-500']">
            {{ t('settings.pages.modules.hearing.sections.section.confidence-threshold.verbose-json-note') }}
          </div>
          <div v-if="verboseJsonNotSupported" :class="['mt-2 flex items-center gap-1.5 text-xs text-amber-500 dark:text-amber-400']">
            <div :class="['i-solar:warning-circle-line-duotone shrink-0']" />
            {{ t('settings.pages.modules.hearing.sections.section.confidence-threshold.verbose-json-unsupported') }}
          </div>
        </div>
      </div>
    </SettingsCard>

    <div :class="['flex flex-col gap-6 w-full md:w-[60%]']">
      <!-- Audio Monitoring Section -->
      <div :class="['w-full rounded-xl']">
        <h2 :class="['mb-4 w-full', 'text-lg text-neutral-500 md:text-2xl dark:text-neutral-400']">
          <div :class="['inline-flex items-center gap-4']">
            <TestDummyMarker />
            <div>
              {{ t('settings.pages.modules.hearing.sections.section.playground.title') }}
            </div>
          </div>
        </h2>

        <p :class="['mb-4', 'text-sm text-neutral-400 dark:text-neutral-500']">
          {{ t('settings.pages.modules.hearing.sections.section.playground.description') }}
        </p>

        <Alert
          v-if="hearingStore.enabled && (error || transcriptionPipelineError)"
          tone="danger"
          :title="t('settings.pages.modules.hearing.sections.section.playground.error-title')"
          :class="['mb-4']"
        >
          <pre :class="['whitespace-pre-wrap break-all']">{{ String(error || transcriptionPipelineError) }}</pre>
        </Alert>

        <!-- Browsers list device IDs only after permission, so starting with no selection uses the default device and asks for permission. -->
        <Button
          :class="['mb-4', 'w-full']"
          data-testid="hearing-playground-monitor-toggle"
          :disabled="!selectedProvider"
          @click="toggleMonitoring"
        >
          {{ isMonitoring
            ? t('settings.pages.modules.hearing.sections.section.playground.stop')
            : t('settings.pages.modules.hearing.sections.section.playground.start') }}
        </Button>

        <HearingPlaygroundTranscripts
          :current="currentTranscription"
          :is-monitoring="isMonitoring"
          :segments="playgroundSegments"
        />

        <div :class="['flex flex-col gap-4']">
          <div :class="['space-y-4']">
            <!-- Audio Level Visualization -->
            <div :class="['space-y-3']">
              <!-- Volume Meter -->
              <LevelMeter :level="volumeLevel" :label="t('settings.pages.modules.hearing.sections.section.playground.input-level')" />

              <!-- VAD Probability Meter (when VAD model is active) -->
              <ThresholdMeter
                v-if="useVADModel && loadedVAD"
                :value="isSpeechProb"
                :threshold="useVADThreshold"
                :label="t('settings.pages.modules.hearing.sections.section.playground.speech-probability')"
                :below-label="t('settings.pages.modules.hearing.sections.section.playground.silence')"
                :above-label="t('settings.pages.modules.hearing.sections.section.playground.speech')"
                :threshold-label="t('settings.pages.modules.hearing.sections.section.playground.detection-threshold.label')"
              />

              <!-- Threshold Controls -->
              <div v-if="useVADModel && loadedVAD" :class="['space-y-3']">
                <FieldRange
                  v-model="useVADThreshold"
                  :label="t('settings.pages.modules.hearing.sections.section.playground.detection-threshold.label')"
                  :description="t('settings.pages.modules.hearing.sections.section.playground.detection-threshold.description')"
                  :min="0.1"
                  :max="0.9"
                  :step="0.05"
                  :format-value="formatVADThreshold"
                />

                <FieldRange
                  v-model="useVADMinSilenceDurationMs"
                  :label="t('settings.pages.modules.hearing.sections.section.playground.end-pause.label')"
                  :description="t('settings.pages.modules.hearing.sections.section.playground.end-pause.description')"
                  :min="200"
                  :max="1500"
                  :step="50"
                  :format-value="value => `${value} ms`"
                />
              </div>

              <div v-else :class="['space-y-3']">
                <FieldRange
                  v-model="useVolumeThreshold"
                  :label="t('settings.pages.modules.hearing.sections.section.playground.detection-threshold.label')"
                  :description="t('settings.pages.modules.hearing.sections.section.playground.detection-threshold.description')"
                  :min="1"
                  :max="80"
                  :step="1"
                  :format-value="value => `${value}%`"
                />
              </div>

              <!-- Speaking Indicator -->
              <div :class="['flex items-center gap-3']">
                <div :class="['h-4 w-4 rounded-full transition-all duration-200', speakingIndicatorClass]" />
                <span :class="['text-sm font-medium']">
                  {{ isSpeech ? t('settings.pages.modules.hearing.sections.section.playground.speaking') : t('settings.pages.modules.hearing.sections.section.playground.silence') }}
                </span>
                <span :class="['ml-auto text-xs text-neutral-500']">
                  {{ useVADModel && loadedVAD ? t('settings.pages.modules.hearing.sections.section.playground.detection.model') : t('settings.pages.modules.hearing.sections.section.playground.detection.volume') }}
                </span>
              </div>

              <!-- VAD Method Selection -->
              <div :class="['border-t border-neutral-200 pt-3 dark:border-neutral-700']">
                <FieldCheckbox
                  v-model="useVADModel"
                  :label="t('settings.pages.modules.hearing.sections.section.playground.detection.use-model.label')"
                  :description="t('settings.pages.modules.hearing.sections.section.playground.detection.use-model.description')"
                />

                <!-- VAD Model Status -->
                <div v-if="useVADModel" :class="['mt-3 space-y-2']">
                  <div v-if="loadingVAD" :class="['flex items-center gap-2 text-primary-600 dark:text-primary-400']">
                    <div :class="['i-solar:spinner-line-duotone animate-spin text-sm']" />
                    <span :class="['text-sm']">{{ t('settings.pages.modules.hearing.sections.section.playground.detection.loading') }}</span>
                  </div>

                  <Alert
                    v-else-if="vadModelError"
                    tone="danger"
                    :title="t('settings.pages.modules.hearing.sections.section.playground.vad-error-title')"
                  >
                    <pre :class="['whitespace-pre-wrap break-all']">{{ String(vadModelError) }}</pre>
                  </Alert>

                  <div v-else-if="loadedVAD" :class="['flex items-center gap-2 text-green-600 dark:text-green-400']">
                    <div :class="['i-solar:check-circle-bold-duotone text-sm']" />
                    <span :class="['text-sm']">{{ t('settings.pages.modules.hearing.sections.section.playground.detection.ready') }}</span>
                    <span :class="['ml-auto text-xs text-neutral-500']">
                      {{ t('settings.pages.modules.hearing.sections.section.playground.detection.probability', { value: `${(isSpeechProb * 100).toFixed(1)}%` }) }}
                    </span>
                  </div>
                </div>
              </div>

              <!-- Voice Activity Visualization (when VAD model is active) -->
              <TimeSeriesChart
                v-if="useVADModel && loadedVAD"
                :history="isSpeechHistory"
                :current-value="isSpeechProb"
                :threshold="useVADThreshold"
                :is-active="isSpeech"
                :title="t('settings.pages.modules.hearing.sections.section.playground.activity.title')"
                :subtitle="t('settings.pages.modules.hearing.sections.section.playground.activity.subtitle')"
                :active-label="t('settings.pages.modules.hearing.sections.section.playground.activity.speaking')"
                :active-legend-label="t('settings.pages.modules.hearing.sections.section.playground.activity.voice-detected')"
                :inactive-legend-label="t('settings.pages.modules.hearing.sections.section.playground.silence')"
                :threshold-label="t('settings.pages.modules.hearing.sections.section.playground.detection-threshold.label')"
                :format-threshold="formatVADThreshold"
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.hearing.transcriber.title
  subtitleKey: settings.pages.modules.hearing.title
  icon: i-solar:soundwave-bold-duotone
  stageTransition:
    name: slide
</route>
