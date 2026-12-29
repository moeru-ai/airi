<script setup lang="ts">
import type { SpeechProvider } from '@proj-airi/provider-inference'
import type { VoiceType } from '@proj-airi/stage-ui/composables'

import { errorMessageFrom } from '@moeru/std'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import {
  RadioCardManySelect,
  RadioCardSimple,
  ScrollRow,
  TestDummyMarker,
  VoiceCardManySelect,
} from '@proj-airi/stage-ui/components'
import { ChatProviderSetupCallout } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useAnalytics } from '@proj-airi/stage-ui/composables'
import { OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_SPEECH_STREAMING_PROVIDER_ID, OFFICIAL_VOICE_PACK_MODEL_ID } from '@proj-airi/stage-ui/libs/providers/providers/official'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { toSpeechRequestOptions, useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import {
  Alert,
  FieldCheckbox,
  FieldInput,
  FieldRange,
  SettingsCard,
  Skeleton,
  Textarea,
} from '@proj-airi/ui'
import { generateSpeech } from '@xsai/audio'
import { storeToRefs } from 'pinia'
import { computed, onMounted, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import { moduleModelSearchKey, moduleProviderSearchKey, speechVoiceSearchKey } from './module-model-search'

const { t } = useI18n()
const authStore = useAuthStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const speechStore = useSpeechStore()
const airiCardStore = useAiriCardStore()
const { moduleSpeechProvidersMetadata } = storeToRefs(providersStore)
const {
  activeSpeechProvider,
  activeSpeechModel,
  activeSpeechVoice,
  activeSpeechVoiceId,
  pitch,
  isLoadingSpeechProviderVoices,
  supportsModelListing,
  providerModels,
  isLoadingActiveProviderModels,
  activeProviderModelError,
  modelSearchQuery,
  speechProviderError,
  ssmlEnabled,
  availableVoices,
} = storeToRefs(speechStore)

const {
  trackTtsProviderSelected,
  trackVoicePreviewPlayed,
  trackVoiceSelected,
} = useAnalytics()

const voiceSearchQuery = ref('')
const useSSML = ref(false)
const testText = ref(t('settings.pages.modules.speech.sections.section.playground.default-text'))
const ssmlText = ref('')
const isGenerating = ref(false)
const audioUrl = ref('')
const audioPlayer = ref<HTMLAudioElement | null>(null)
const errorMessage = ref('')
let previewCancellation = new AbortController()

watch(() => speechStore.enabled, (enabled) => {
  if (enabled) {
    previewCancellation = new AbortController()
  }
  else {
    previewCancellation.abort()
    stopTestAudio()
    errorMessage.value = ''
  }
}, { immediate: true, flush: 'sync' })

const STREAMING_MODEL_OPTION_PREFIX = 'streaming:'

const selectableSpeechSources = computed(() => {
  const configuredSources = moduleSpeechProvidersMetadata.value
    .filter(metadata =>
      metadata.id !== 'speech-noop'
      && metadata.id !== OFFICIAL_SPEECH_STREAMING_PROVIDER_ID,
    )
    .map(metadata => ({
      id: metadata.id,
      providerId: metadata.id,
      title: metadata.localizedName || 'Unknown',
      description: metadata.localizedDescription,
    }))

  return [
    {
      id: 'speech-noop',
      providerId: 'speech-noop',
      title: t('settings.pages.modules.availability.none'),
      description: undefined,
    },
    ...configuredSources,
  ]
})

const displayedSpeechSource = computed({
  get: () => {
    if (!speechStore.enabled)
      return 'speech-noop'
    if (activeSpeechProvider.value === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
      return OFFICIAL_SPEECH_PROVIDER_ID
    return activeSpeechProvider.value
  },
  set: (value: string) => {
    void selectSpeechSource(value).catch((error) => {
      errorMessage.value = errorMessageFrom(error) ?? 'An unknown error occurred'
    })
  },
})

const isOfficialSpeechSourceSelected = computed(() => displayedSpeechSource.value === OFFICIAL_SPEECH_PROVIDER_ID)

function streamingModelOptionId(modelId: string) {
  return `${STREAMING_MODEL_OPTION_PREFIX}${modelId}`
}

function modelIdFromStreamingOptionId(optionId: string) {
  return optionId.startsWith(STREAMING_MODEL_OPTION_PREFIX)
    ? optionId.slice(STREAMING_MODEL_OPTION_PREFIX.length)
    : null
}

/**
 * Adds the localized price to an option description when the server bills the option above the base price.
 * The server sends the multiplier as data, so the label follows the interface language.
 */
function describeWithCost(description: string | undefined, costMultiplier: number | undefined) {
  if (costMultiplier === undefined || costMultiplier === 1)
    return description
  const cost = t('settings.pages.modules.speech.sections.section.provider-voice-selection.cost_multiplier', { multiplier: costMultiplier })
  return description ? `${description} · ${cost}` : cost
}

const displayedProviderModels = computed(() => {
  if (!isOfficialSpeechSourceSelected.value)
    return providerModels.value

  const regularModels = providersStore.getModelsForProvider(OFFICIAL_SPEECH_PROVIDER_ID).map(model => model.id === OFFICIAL_VOICE_PACK_MODEL_ID
    ? {
        ...model,
        name: t('settings.pages.modules.speech.sections.section.voice-pack.title'),
        description: t('settings.pages.modules.speech.sections.section.voice-pack.description'),
      }
    : { ...model, description: describeWithCost(model.description, model.costMultiplier) })
  const streamingModels = providersStore.getModelsForProvider(OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
  return [
    ...regularModels,
    ...streamingModels.map(model => ({
      ...model,
      id: streamingModelOptionId(model.id),
      name: model.name,
      description: model.description || t('settings.pages.modules.speech.sections.section.provider-voice-selection.streaming_model_description'),
    })),
  ]
})

/**
 * The search marker of a model option. The official card lists the models of the regular and the streaming provider,
 * so each option names the provider that owns it, not the active one.
 */
function speechModelSearchKey(optionId: string) {
  const streamingModelId = modelIdFromStreamingOptionId(optionId)
  if (streamingModelId != null)
    return moduleModelSearchKey('speech', OFFICIAL_SPEECH_STREAMING_PROVIDER_ID, streamingModelId)
  return moduleModelSearchKey('speech', isOfficialSpeechSourceSelected.value ? OFFICIAL_SPEECH_PROVIDER_ID : activeSpeechProvider.value, optionId)
}

const displayedSpeechModel = computed({
  get: () => activeSpeechProvider.value === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID && activeSpeechModel.value
    ? streamingModelOptionId(activeSpeechModel.value)
    : activeSpeechModel.value,
  set: (value: string) => {
    void selectSpeechModel(value).catch((error) => {
      errorMessage.value = errorMessageFrom(error) ?? 'An unknown error occurred'
    })
  },
})

const currentSpeechModelId = computed(() => activeSpeechModel.value || '')

const displayedModelsLoading = computed(() => {
  if (!isOfficialSpeechSourceSelected.value)
    return isLoadingActiveProviderModels.value
  return providersStore.isLoadingModels[OFFICIAL_SPEECH_PROVIDER_ID]
    || providersStore.isLoadingModels[OFFICIAL_SPEECH_STREAMING_PROVIDER_ID]
    || false
})

const displayedModelError = computed(() => {
  if (!isOfficialSpeechSourceSelected.value)
    return activeProviderModelError.value
  return providersStore.modelLoadError[OFFICIAL_SPEECH_PROVIDER_ID]
    || providersStore.modelLoadError[OFFICIAL_SPEECH_STREAMING_PROVIDER_ID]
    || null
})

const displayedVoiceOptions = computed(() => {
  return (availableVoices.value[activeSpeechProvider.value] ?? [])
    .filter((voice) => {
      if (!activeSpeechModel.value)
        return true
      return !voice.compatibleModels || voice.compatibleModels.includes(activeSpeechModel.value)
    })
    .map(voice => ({
      id: voice.id,
      name: voice.name,
      description: describeWithCost(voice.description, voice.costMultiplier),
      previewURL: voice.previewURL,
      customizable: false,
    }))
})

const displayedSpeechVoiceId = computed({
  get: () => activeSpeechVoiceId.value,
  set: (value: string) => {
    activeSpeechVoiceId.value = value
  },
})

const currentSpeechVoiceId = computed(() => activeSpeechVoiceId.value || '')

/**
 * Resolves the current TTS model id for low-cardinality analytics payloads.
 */
function currentTtsModelId() {
  return activeSpeechModel.value || 'unknown'
}

/**
 * Checks whether the selected provider is one of AIRI's official TTS providers.
 */
function isOfficialTtsProvider(providerId: string) {
  return providerId === OFFICIAL_SPEECH_PROVIDER_ID || providerId === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
}

/**
 * Classifies the selected voice without sending free-form provider config as a dimension.
 */
function currentVoiceType(voiceId: string, providerId = activeSpeechProvider.value): VoiceType {
  const catalogVoice = availableVoices.value[providerId]?.some(voice => voice.id === voiceId)
  if (catalogVoice)
    return providerId === OFFICIAL_SPEECH_PROVIDER_ID || providerId === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID ? 'official_selected' : 'custom_configured'

  return 'custom_configured'
}

/**
 * Builds bounded voice analytics fields for catalog, voice pack, and manual voices.
 */
function voiceAnalyticsPayload(
  voiceId: string,
  providerId = activeSpeechProvider.value,
): {
  voice_id: string
  voice_type: VoiceType
} {
  const voiceType = currentVoiceType(voiceId, providerId)
  const isCatalogVoice = availableVoices.value[providerId]?.some(voice => voice.id === voiceId) ?? false
  const shouldBucketVoiceId = voiceType === 'custom_configured' && !isCatalogVoice

  return {
    voice_id: shouldBucketVoiceId ? 'custom' : voiceId,
    voice_type: voiceType,
  }
}

/**
 * Adds server-side TTS analytics metadata to official preview requests.
 */
function withManualPreviewAnalytics(
  providerConfig: Record<string, unknown> | undefined,
  providerId: string,
  voiceType: VoiceType,
): Record<string, unknown> {
  if (providerId !== OFFICIAL_SPEECH_PROVIDER_ID && providerId !== OFFICIAL_SPEECH_STREAMING_PROVIDER_ID)
    return providerConfig ?? {}

  return {
    ...providerConfig,
    airi_analytics: {
      source: 'manual_preview',
      trigger: 'manual',
      voice_type: voiceType,
    },
  }
}

/**
 * Tracks explicit voice selection from catalog or custom input controls.
 */
function selectSpeechVoice(voiceId: string | undefined) {
  if (!voiceId)
    return

  trackVoiceSelected({
    tts_provider_id: activeSpeechProvider.value || 'unknown',
    tts_model_id: currentTtsModelId(),
    ...voiceAnalyticsPayload(voiceId),
    source: 'settings',
  })
}

async function selectSpeechSource(sourceId: string) {
  const selection = await speechStore.selectSource(sourceId)
  if (!selection) {
    stopTestAudio()
    errorMessage.value = ''
    return
  }
  const providerId = providerStore.providers[sourceId]?.definitionId || sourceId
  // Use this command's receipt: another selection can reach the store before
  // this caller resumes, but must not relabel this analytics event.
  trackTtsProviderSelected({
    tts_provider_id: providerId,
    tts_model_id: selection.model || 'unknown',
    source: 'settings',
  })
}

/** Resolves the displayed model option before committing it in the leader. */
async function selectSpeechModel(modelOptionId: string) {
  const streamingModelId = modelIdFromStreamingOptionId(modelOptionId)
  const nextProvider = streamingModelId == null
    ? activeSpeechProvider.value === OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
      ? OFFICIAL_SPEECH_PROVIDER_ID
      : activeSpeechProvider.value
    : OFFICIAL_SPEECH_STREAMING_PROVIDER_ID
  const nextModel = streamingModelId ?? modelOptionId

  await speechStore.selectProviderModel(nextProvider, nextModel)
}

/** Applies provider defaults in the leader without a follower state proposal. */
async function syncOpenAICompatibleSettings() {
  if (!speechStore.enabled || activeSpeechProvider.value !== 'openai-compatible-audio-speech')
    return

  const providerConfig = providerStore.getProviderConfig(activeSpeechProvider.value)
  // Empty provider fields select the same OpenAI defaults as the provider form.
  await speechStore.selectProviderModel(
    activeSpeechProvider.value,
    providerConfig?.model as string || 'tts-1',
    providerConfig?.voice as string || 'alloy',
  )
}

onMounted(async () => {
  try {
    await providersStore.loadModelsForConfiguredProviders()
    await speechStore.loadVoicesForProvider(activeSpeechProvider.value, activeSpeechModel.value || undefined)
    await syncOpenAICompatibleSettings()
  }
  catch (error) {
    // Closing a renderer rejects pending RPCs even after its page unmounts.
    errorMessage.value = errorMessageFrom(error) ?? 'An unknown error occurred'
  }
})

watch(activeSpeechProvider, async (newProvider) => {
  try {
    await providersStore.loadModelsForConfiguredProviders()
    if (newProvider !== activeSpeechProvider.value)
      return

    // Model discovery can finish after the selection commit. The leader loader
    // resolves defaults from that catalog before it requests matching voices.
    await speechStore.loadVoicesForProvider(newProvider, activeSpeechModel.value || undefined)
    if (newProvider !== activeSpeechProvider.value)
      return

    await syncOpenAICompatibleSettings()
  }
  catch (error) {
    // An obsolete provider request must not replace the current form error.
    if (newProvider === activeSpeechProvider.value)
      errorMessage.value = errorMessageFrom(error) ?? 'An unknown error occurred'
  }
})

// Function to generate speech
async function generateTestSpeech() {
  if (!speechStore.enabled)
    return
  const signal = previewCancellation.signal
  if (!testText.value.trim() && !useSSML.value)
    return

  if (useSSML.value && !ssmlText.value.trim())
    return

  const provider = await providersStore.getProviderInstance<SpeechProvider>(activeSpeechProvider.value)
  if (signal.aborted)
    return
  if (!provider) {
    console.error('Failed to initialize speech provider')
    return
  }

  const providerConfig = providerStore.getProviderConfig(activeSpeechProvider.value)

  // For OpenAI Compatible providers, fall back to provider config for model and voice
  let model = activeSpeechModel.value
  let voice = activeSpeechVoice.value

  if (activeSpeechProvider.value === 'openai-compatible-audio-speech') {
    if (!model && providerConfig?.model) {
      model = providerConfig.model as string
    }
    if (!voice && providerConfig?.voice) {
      voice = {
        id: providerConfig.voice as string,
        name: providerConfig.voice as string,
        description: providerConfig.voice as string,
        previewURL: '',
        languages: [{ code: 'en', title: 'English' }],
        provider: activeSpeechProvider.value,
        gender: 'neutral',
      }
    }
  }

  if (!model) {
    console.error('No model selected')
    return
  }

  if (!voice) {
    console.error('No voice selected')
    return
  }

  const previewVoice = voice
  const previewModel = model
  const previewProvider = activeSpeechProvider.value || 'unknown'
  const previewAnalytics = voiceAnalyticsPayload(previewVoice.id, previewProvider)
  const previewStartedAt = performance.now()

  isGenerating.value = true
  errorMessage.value = ''

  try {
    // Stop any currently playing audio
    if (audioUrl.value) {
      stopTestAudio()
    }

    const speechRequest = useSSML.value
      ? {
          input: ssmlText.value,
          providerConfig,
        }
      : speechStore.resolveSpeechInput({
          text: testText.value,
          voice,
          providerConfig: {
            ...providerConfig,
            pitch: ssmlEnabled.value ? pitch.value : undefined,
          },
          forceSSML: ssmlEnabled.value,
          supportsSSML: speechStore.supportsSSML,
        })

    const { extraOptions, providerOptions } = toSpeechRequestOptions(
      withManualPreviewAnalytics(speechRequest.providerConfig, previewProvider, previewAnalytics.voice_type),
    )
    const blob = await generateSpeech(provider.speech(model, extraOptions), {
      input: speechRequest.input,
      providerOptions,
      signal,
      voice: voice.id,
    })

    signal.throwIfAborted()

    audioUrl.value = URL.createObjectURL(blob)
    const previewDurationMs = Math.round(performance.now() - previewStartedAt)

    // Play the audio
    setTimeout(() => {
      if (!signal.aborted && audioPlayer.value) {
        void audioPlayer.value.play()
          .then(() => {
            trackVoicePreviewPlayed({
              tts_provider_id: previewProvider,
              tts_model_id: previewModel,
              ...previewAnalytics,
              source: 'manual_preview',
              is_official: isOfficialTtsProvider(previewProvider),
              duration_ms: previewDurationMs,
            })
          })
          .catch(() => {})
      }
    }, 100)
  }
  catch (error) {
    if (signal.aborted)
      return
    console.error('Error generating speech:', error)
    errorMessage.value = errorMessageFrom(error) || 'An unknown error occurred'
  }
  finally {
    isGenerating.value = false
  }
}

// Function to stop audio playback
function stopTestAudio() {
  if (audioPlayer.value) {
    audioPlayer.value.pause()
    audioPlayer.value.currentTime = 0
  }

  // Clean up the object URL to prevent memory leaks
  if (audioUrl.value) {
    URL.revokeObjectURL(audioUrl.value)
    audioUrl.value = ''
  }
}

// Clean up when component is unmounted
onUnmounted(() => {
  previewCancellation.abort()
  stopTestAudio()
})

function updateCustomVoiceName(value: string | undefined) {
  activeSpeechVoiceId.value = value || ''
  if (!value) {
    activeSpeechVoice.value = undefined
    return
  }

  activeSpeechVoice.value = {
    id: value,
    name: value,
    description: value,
    previewURL: value,
    languages: [{ code: 'en', title: 'English' }],
    provider: activeSpeechProvider.value,
    gender: 'male',
  }
}

/**
 * Tracks a manual voice after the input value is committed by the user.
 */
function commitCustomVoiceSelection() {
  selectSpeechVoice(activeSpeechVoiceId.value)
}

/** Routes manual model edits through the same leader commit as listed models. */
async function updateCustomModelName(value: string | undefined) {
  errorMessage.value = ''
  try {
    await speechStore.selectProviderModel(activeSpeechProvider.value, value || '')
  }
  catch (error) {
    errorMessage.value = errorMessageFrom(error) ?? 'An unknown error occurred'
  }
}

async function handleDeleteProvider(providerId: string) {
  if (providerId === 'speech-noop') {
    return
  }

  await airiCardStore.clearProviderSelections(providerId)
  await providersStore.deleteProvider(providerId)
}
</script>

<template>
  <Alert v-if="errorMessage" tone="danger">
    <pre :class="['whitespace-pre-wrap break-all']">{{ String(errorMessage) }}</pre>
  </Alert>
  <ChatProviderSetupCallout v-if="isCustomProvidersDisabled() && !authStore.isAuthenticated" @sign-in="authStore.requestLogin()" />
  <div
    v-else
    :class="[
      'flex flex-col gap-6',
      'md:flex-row',
    ]"
  >
    <SettingsCard class="md:w-[40%]">
      <FieldCheckbox v-model="speechStore.enabled" :label="t('settings.pages.modules.speech.title')" />
      <div v-if="!isCustomProvidersDisabled()" class="flex flex-col gap-4">
        <div>
          <h2
            :class="[
              'text-lg text-neutral-500',
              'md:text-2xl',
              'dark:text-neutral-400',
            ]"
          >
            {{ t('settings.pages.modules.speech.sections.section.provider-voice-selection.title') }}
          </h2>
          <div class="text-neutral-400 dark:text-neutral-500">
            <span>{{ t('settings.pages.modules.speech.sections.section.provider-voice-selection.description') }}</span>
          </div>
        </div>
        <div class="max-w-full">
          <ScrollRow
            v-if="selectableSpeechSources.length > 0"
            as="fieldset"
            role="radiogroup"
          >
            <RadioCardSimple
              v-for="source in selectableSpeechSources"
              :id="source.id"
              :key="source.id"
              v-model="displayedSpeechSource"
              :data-settings-search="moduleProviderSearchKey('speech', source.providerId)"
              name="speech-provider"
              :value="source.id"
              :title="source.title"
              :description="source.description"
            >
              <template #topRight>
                <button
                  v-if="source.providerId && source.providerId !== 'speech-noop' && !source.providerId.startsWith('official-provider')"
                  type="button"
                  :class="[
                    'rounded',
                    'bg-neutral-100',
                    'p-1',
                    'text-neutral-600',
                    'transition-colors',
                    'dark:bg-neutral-800/60 dark:text-neutral-300',
                    'hover:bg-neutral-200',
                    'dark:hover:bg-neutral-700/60',
                  ]"
                  @click.stop.prevent="handleDeleteProvider(source.providerId)"
                >
                  <div class="i-solar:trash-bin-trash-bold-duotone text-base" />
                </button>
              </template>
            </RadioCardSimple>
            <RouterLink
              to="/settings/providers#speech"
              :class="[
                'relative min-w-50 w-fit',
                'flex flex-col items-center justify-center',
                'rounded-xl p-4',
                'border-2 border-solid border-neutral-100',
                'bg-white dark:border-neutral-900',
                'dark:bg-neutral-900/20',
                'hover:bg-neutral-50 dark:hover:bg-neutral-900/50',
                'transition-all duration-200 ease-in-out',
              ]"
            >
              <div
                :class="[
                  'i-solar:add-circle-line-duotone',
                  'text-2xl text-neutral-500',
                  'dark:text-neutral-500',
                ]"
              />
              <div
                :class="[
                  'bg-dotted-neutral-200/80',
                  'dark:bg-dotted-neutral-700/50',
                  'absolute inset-0 z--1',
                ]"

                style="background-size: 10px 10px; mask-image: linear-gradient(165deg, white 30%, transparent 50%);"
              />
            </RouterLink>
          </ScrollRow>
          <div v-else>
            <RouterLink
              :class="[
                'flex items-center gap-3',
                'rounded-lg',
                'bg-neutral-50',
                'p-4',
                'transition-colors duration-200 ease-in-out',
                'dark:bg-neutral-800',
              ]"
              to="/settings/providers"
            >
              <div
                :class="[
                  'i-solar:warning-circle-line-duotone',
                  'text-2xl text-amber-500',
                  'dark:text-amber-400',
                ]"
              />
              <div class="flex flex-col">
                <span class="font-medium">{{ t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_providers_configured_title') }}</span>
                <span class="text-sm text-neutral-400 dark:text-neutral-500">{{ t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_providers_configured_description') }}</span>
              </div>
              <div
                :class="[
                  'i-solar:arrow-right-line-duotone',
                  'ml-auto',
                  'text-xl text-neutral-400',
                  'dark:text-neutral-500',
                ]"
              />
            </RouterLink>
          </div>
        </div>
      </div>

      <!-- Model selection section -->
      <div v-if="speechStore.enabled && activeSpeechProvider && activeSpeechProvider !== 'speech-noop'">
        <div class="flex flex-col gap-4">
          <div>
            <h2
              :class="[
                'text-lg text-neutral-500',
                'md:text-2xl',
                'dark:text-neutral-400',
              ]"
            >
              {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title') }}
            </h2>
            <div
              :class="[
                'flex flex-col items-start gap-1',
                'text-neutral-400',
                'md:flex-row md:items-center md:justify-between',
                'dark:text-neutral-400',
              ]"
            >
              <span v-if="!isCustomProvidersDisabled()">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.subtitle') }}</span>
              <span
                v-if="currentSpeechModelId" :class="[
                  'text-sm text-neutral-400 font-medium',
                  'dark:text-neutral-400',
                ]"
              >{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.current_model_label') }} {{ displayedProviderModels.find(model => model.id === currentSpeechModelId)?.name ?? currentSpeechModelId }}</span>
            </div>
          </div>

          <!-- Manual input for OpenAI Compatible -->
          <div v-if="activeSpeechProvider === 'openai-compatible-audio-speech'">
            <FieldInput
              :model-value="activeSpeechModel || ''"
              :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title')"
              :description="t('settings.pages.providers.provider.common.fields.field.model.speech-description-manual')"
              placeholder="tts-1"
              @update:model-value="updateCustomModelName"
            />
          </div>

          <!-- Model listing for other providers -->
          <div v-else-if="supportsModelListing" class="flex flex-col gap-4">
            <!-- Loading state -->
            <div
              v-if="displayedModelsLoading" :class="[
                'flex items-center justify-center',
                'py-4',
              ]"
            >
              <div class="mr-2 animate-spin">
                <div class="i-solar:spinner-line-duotone text-xl" />
              </div>
              <span>{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.loading') }}</span>
            </div>

            <!-- Error state -->
            <template v-else-if="displayedModelError">
              <Alert tone="danger" :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.error')">
                <pre :class="['whitespace-pre-wrap break-all']">{{ String(displayedModelError) }}</pre>
              </Alert>

              <FieldInput
                v-if="!isCustomProvidersDisabled()"
                :model-value="activeSpeechModel || ''"
                :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title')"
                :description="t('settings.pages.modules.speech.sections.section.provider-voice-selection.manual-model.discovery-failed')"
                :placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.manual_model_placeholder')"
                @update:model-value="updateCustomModelName"
              />
            </template>

            <!-- No models available -->
            <template v-else-if="displayedProviderModels.length === 0 && !displayedModelsLoading">
              <Alert tone="warning" :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_models')">
                <span v-if="!isCustomProvidersDisabled()">{{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_models_description') }}</span>
              </Alert>

              <FieldInput
                v-if="!isCustomProvidersDisabled()"
                :model-value="activeSpeechModel || ''"
                :label="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title')"
                :description="t('settings.pages.modules.speech.sections.section.provider-voice-selection.manual-model.none-returned')"
                :placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.manual_model_placeholder')"
                @update:model-value="updateCustomModelName"
              />
            </template>

            <!-- Using the new RadioCardManySelect component -->
            <template v-else-if="displayedProviderModels.length > 0">
              <RadioCardManySelect
                v-model="displayedSpeechModel"
                v-model:search-query="modelSearchQuery"
                :items="displayedProviderModels"
                :search-key-of="model => speechModelSearchKey(model.id)"
                :searchable="true"
                :search-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_placeholder')"
                :search-no-results-title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results')"
                :search-no-results-description="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.no_search_results_description', { query: modelSearchQuery })"
                :search-results-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.search_results', { count: '{count}', total: '{total}' })"
                :custom-input-placeholder="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.custom_model_placeholder')"
                :expand-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.expand')"
                :collapse-button-text="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.collapse')"
                expanded-class="mb-12"
                @update:custom-value="updateCustomModelName"
              />
            </template>
          </div>
        </div>
      </div>

      <!-- Voice Configuration Section -->
      <div v-if="speechStore.enabled && activeSpeechProvider && activeSpeechProvider !== 'speech-noop'">
        <div class="flex flex-col gap-4">
          <div>
            <h2
              :class="[
                'text-lg text-neutral-500',
                'md:text-2xl',
                'dark:text-neutral-400',
              ]"
            >
              {{ t('settings.pages.modules.speech.sections.section.voice-settings.title') }}
            </h2>
            <div
              :class="[
                'flex flex-col items-start gap-1',
                'text-neutral-400',
                'md:flex-row md:items-center md:justify-between',
                'dark:text-neutral-500',
              ]"
            >
              <span>{{ t('settings.pages.modules.speech.sections.section.voice-settings.description') }}</span>
              <span
                v-if="currentSpeechVoiceId" :class="[
                  'text-sm text-neutral-400 font-medium',
                  'dark:text-neutral-400',
                ]"
              >
                {{ t('settings.pages.modules.speech.sections.section.voice-settings.current-voice') }} {{ displayedVoiceOptions.find(voice => voice.id === currentSpeechVoiceId)?.name ?? currentSpeechVoiceId }}
              </span>
            </div>
          </div>

          <!-- Loading state -->
          <div v-if="isLoadingSpeechProviderVoices">
            <div class="flex flex-col gap-4">
              <Skeleton
                :class="[
                  'w-full',
                  'rounded-lg',
                  'p-2.5',
                  'text-sm',
                ]"
              >
                <div class="h-1lh" />
              </Skeleton>
              <div class="flex flex-row gap-4">
                <Skeleton
                  :class="[
                    'w-full',
                    'rounded-lg',
                    'p-4',
                    'text-sm',
                  ]"
                >
                  <div class="h-1lh" />
                </Skeleton>
                <Skeleton
                  :class="[
                    'w-full',
                    'rounded-lg',
                    'p-4',
                    'text-sm',
                  ]"
                >
                  <div class="h-1lh" />
                </Skeleton>
                <Skeleton
                  :class="[
                    'w-full',
                    'rounded-lg',
                    'p-4',
                    'text-sm',
                  ]"
                >
                  <div class="h-1lh" />
                </Skeleton>
              </div>
              <Skeleton
                :class="[
                  'w-full',
                  'rounded-lg',
                  'p-3',
                  'text-sm',
                ]"
              >
                <div class="h-1lh" />
              </Skeleton>
            </div>
          </div>

          <!-- Error state -->
          <!-- Voice selection with RadioCardManySelect (skip for OpenAI Compatible) -->
          <div
            v-else-if="activeSpeechProvider !== 'openai-compatible-audio-speech' && displayedVoiceOptions.length > 0"
            class="space-y-6"
          >
            <VoiceCardManySelect
              v-model:search-query="voiceSearchQuery"
              v-model:voice-id="displayedSpeechVoiceId"
              :voices="displayedVoiceOptions"
              :search-key-of="voice => speechVoiceSearchKey(activeSpeechProvider, voice.id)"
              :searchable="true"
              :search-placeholder="t('settings.pages.modules.speech.sections.section.provider-voice-selection.search_voices_placeholder')"
              :search-no-results-title="t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_voices')"
              :search-no-results-description="isCustomProvidersDisabled() ? undefined : t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_voices_description')"
              :search-results-text="t('settings.pages.modules.speech.sections.section.provider-voice-selection.search_voices_results', { count: '{count}', total: '{total}' })"
              :unsupported-voice-warning-title="t('settings.pages.modules.speech.sections.section.provider-voice-selection.unsupported_voice_warning_title')"
              :unsupported-voice-warning-content="t('settings.pages.modules.speech.sections.section.provider-voice-selection.unsupported_voice_warning_content')"
              :custom-input-placeholder="t('settings.pages.modules.speech.sections.section.provider-voice-selection.custom_voice_placeholder')"
              :expand-button-text="t('settings.pages.modules.speech.sections.section.provider-voice-selection.show_more')"
              :collapse-button-text="t('settings.pages.modules.speech.sections.section.provider-voice-selection.show_less')"
              :play-button-text="t('settings.pages.modules.speech.sections.section.provider-voice-selection.play_sample')"
              :pause-button-text="t('settings.pages.modules.speech.sections.section.provider-voice-selection.pause')"
              @update:custom-value="updateCustomVoiceName"
              @update:voice-id="selectSpeechVoice"
            />
          </div>

          <Alert
            v-else-if="speechProviderError"
            tone="danger"
            :title="t('settings.pages.modules.speech.sections.section.provider-voice-selection.load_error')"
            :class="['mb-2']"
          >
            <pre :class="['whitespace-pre-wrap break-all']">{{ String(speechProviderError) }}</pre>
          </Alert>

          <!-- No voices available -->
          <Alert
            v-else
            tone="warning"
            :title="t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_voices')"
            :class="['mb-2']"
          >
            <template v-if="!isCustomProvidersDisabled()">
              {{ t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_voices_description') }}.
              {{ t('settings.pages.modules.speech.sections.section.provider-voice-selection.no_voices_hint') }}
            </template>
          </Alert>

          <!-- Voice parameters -->
          <div class="flex flex-col gap-4">
            <FieldRange
              v-model="pitch"
              :label="t('settings.pages.providers.provider.common.fields.field.pitch.label')"
              :description="t('settings.pages.modules.speech.sections.section.voice-settings.pitch-description')"
              :min="-100" :max="100" :step="1"
              :format-value="value => `${value}%`"
            />
            <!-- SSML Support -->
            <FieldCheckbox
              v-model="ssmlEnabled"
              :label="t('settings.pages.modules.speech.sections.section.voice-settings.ssml.label')"
              :description="t('settings.pages.modules.speech.sections.section.voice-settings.ssml.description')"
            />
          </div>

          <!-- Manual voice input when no voices are available or for OpenAI Compatible -->
          <div
            v-if="!isCustomProvidersDisabled() && (activeSpeechProvider === 'openai-compatible-audio-speech' || !availableVoices[activeSpeechProvider] || availableVoices[activeSpeechProvider].length === 0)"
            class="mt-2 space-y-6"
          >
            <FieldInput
              type="text"
              :model-value="activeSpeechVoiceId || ''"
              :label="t('settings.pages.modules.speech.sections.section.voice-settings.voice-name.label')"
              :description="t('settings.pages.modules.speech.sections.section.voice-settings.voice-name.description')"
              :placeholder="t('settings.pages.modules.speech.sections.section.voice-settings.voice-name.placeholder')"
              @change="commitCustomVoiceSelection"
              @update:model-value="updateCustomVoiceName"
            />

            <!-- Model selection for ElevenLabs -->
            <div v-if="activeSpeechProvider === 'elevenlabs'">
              <label
                :class="[
                  'mb-1',
                  'block',
                  'text-sm font-medium',
                ]"
              >
                {{ t('settings.pages.modules.consciousness.sections.section.provider-model-selection.title') }}
              </label>
              <select
                v-model="displayedSpeechModel"
                :class="[
                  'w-full px-3 py-2',
                  'border border-neutral-300 rounded dark:border-neutral-700',
                  'bg-white dark:bg-neutral-900',
                ]"
              >
                <option value="eleven_monolingual_v1">
                  Monolingual v1
                </option>
                <option value="eleven_multilingual_v1">
                  Multilingual v1
                </option>
                <option value="eleven_multilingual_v2">
                  Multilingual v2
                </option>
              </select>
            </div>
          </div>
        </div>
      </div>
    </SettingsCard>

    <div
      :class="[
        'w-full',
        'flex flex-col gap-6',
        'md:w-[60%]',
      ]"
    >
      <div class="w-full rounded-xl">
        <h2
          :class="[
            'mb-4',
            'w-full',
            'text-lg text-neutral-500',
            'md:text-2xl',
            'dark:text-neutral-400',
          ]"
        >
          <div class="inline-flex items-center gap-4">
            <TestDummyMarker />
            <div>
              {{ t('settings.pages.providers.provider.elevenlabs.playground.title') }}
            </div>
          </div>
        </h2>
        <div class="flex flex-col gap-4">
          <FieldCheckbox
            v-model="useSSML"
            :label="t('settings.pages.modules.speech.sections.section.voice-settings.use-ssml.label')"
            :description="t('settings.pages.modules.speech.sections.section.voice-settings.use-ssml.description')"
          />

          <template v-if="!useSSML">
            <Textarea
              v-model="testText" class="h-24 w-full"
              :placeholder="t('settings.pages.providers.provider.elevenlabs.playground.fields.field.input.placeholder')"
            />
          </template>
          <template v-else>
            <textarea
              v-model="ssmlText"
              :placeholder="t('settings.pages.modules.speech.sections.section.voice-settings.input-ssml.placeholder')"
              :class="[
                'h-48 w-full',
                'border-2 border-neutral-100 rounded-lg border-solid outline-none',
                'bg-neutral-100',
                'px-3 py-2',
                'text-sm font-mono',
                'transition-all duration-250 ease-in-out',
                'dark:border-neutral-800 dark:bg-neutral-800',
                'focus:border-neutral-200 focus:bg-neutral-50',
                'dark:focus:border-neutral-700 dark:focus:bg-neutral-900',
              ]"
            />
          </template>

          <div class="flex flex-row gap-4">
            <button
              :disabled="!speechStore.enabled || isGenerating || (!testText.trim() && !useSSML) || (useSSML && !ssmlText.trim()) || !activeSpeechVoice"
              :class="[
                'rounded-lg px-4 py-2 text-sm transition-colors duration-250 ease-in-out',
                'bg-neutral-700 text-neutral-100 dark:bg-neutral-300 dark:text-neutral-900',
                { 'opacity-50 cursor-not-allowed': !speechStore.enabled || isGenerating || (!testText.trim() && !useSSML) || (useSSML && !ssmlText.trim()) || !activeSpeechVoice },
              ]"
              @click="generateTestSpeech"
            >
              <div :class="['flex flex-row items-center gap-2']">
                <div :class="['i-solar:play-circle-bold-duotone']" />
                <span>{{ isGenerating ? t('settings.pages.providers.provider.elevenlabs.playground.buttons.button.test-voice.generating') : t('settings.pages.providers.provider.elevenlabs.playground.buttons.button.test-voice.label') }}</span>
              </div>
            </button>
            <button
              v-if="audioUrl"
              :class="['rounded-lg px-4 py-2 text-sm transition-colors duration-250 ease-in-out', 'bg-primary-100 dark:bg-primary-900/50']"
              @click="stopTestAudio"
            >
              <div :class="['flex flex-row items-center gap-2']">
                <div :class="['i-solar:stop-circle-bold-duotone']" />
                <span>{{ t('settings.pages.modules.speech.sections.section.playground.buttons.stop.label') }}</span>
              </div>
            </button>
          </div>
          <audio v-if="audioUrl" ref="audioPlayer" :src="audioUrl" controls class="mt-2 w-full" />
        </div>
      </div>
    </div>
  </div>

  <div
    v-motion
    :class="[
      'pointer-events-none',
      'fixed bottom-0 right--5 top-[calc(100dvh-15rem)] z--1',
      'size-60',
      'flex items-center justify-center',
      'text-neutral-200/50',
      'dark:text-neutral-600/20',
    ]"

    :initial="{ scale: 0.9, opacity: 0, x: 20 }"
    :enter="{ scale: 1, opacity: 1, x: 0 }"
    :duration="500"
  >
    <div class="i-solar:user-speak-rounded-bold-duotone text-60" />
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.speech.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
