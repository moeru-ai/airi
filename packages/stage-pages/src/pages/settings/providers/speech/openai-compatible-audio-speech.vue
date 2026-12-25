<script setup lang="ts">
import type { SpeechProvider } from '@proj-airi/provider-inference'

import { SpeechPlaygroundOpenAICompatible, SpeechProviderSettings } from '@proj-airi/stage-ui/components'
import { useProviderValidation } from '@proj-airi/stage-ui/composables/use-provider-validation'
import { getDefinedProvider } from '@proj-airi/stage-ui/libs'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert, Button, FieldCheckbox, FieldInput, FieldRange } from '@proj-airi/ui'
import { computedAsync } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)
const { t } = useI18n()

const defaultVoiceSettings = {
  speed: 1.0,
}

// Get provider metadata
const providerId = 'openai-compatible-audio-speech'
const defaultModel = 'tts-1'
const defaultVoice = 'alloy'

// Initialize speed from provider config or default
const speed = ref<number>(
  (providers.value[providerId] as any)?.voiceSettings?.speed
  || (providers.value[providerId] as any)?.speed
  || defaultVoiceSettings.speed,
)

// Model selection (store raw string; empty string is valid while editing — default is applied only at API call)
const model = computed({
  get: () => {
    const raw = providers.value[providerId]?.model as string | undefined | null
    return raw ?? ''
  },
  set: (value) => {
    if (!providers.value[providerId])
      providers.value[providerId] = {}
    providers.value[providerId].model = value
  },
})

// Controls whether speech requests send `stream_format: "audio"`. Defaults to on.
const streamAudio = computed(() => providers.value[providerId]?.streamAudio !== false)

async function setStreamAudio(value: boolean) {
  await providerStore.patchProviderConfig(providerId, { streamAudio: value })
}

// The speech store requests `pcm` for chat replies and the playground when this is on.
const streamPcm = computed(() => providers.value[providerId]?.streamPcm === true)

/**
 * Triggering workflow:
 * FieldCheckbox `update:modelValue` -> {@link setStreamPcm} -> {@link providerStore.patchProviderConfig}.
 */
async function setStreamPcm(value: boolean) {
  // The leader merges only this field, so a settings window does not overwrite newer provider data.
  await providerStore.patchProviderConfig(providerId, { streamPcm: value })
}

const defaultPcmSampleRate = 24000

const pcmSampleRateInput = ref<number | undefined>(
  typeof providers.value[providerId]?.pcmSampleRate === 'number'
    ? providers.value[providerId].pcmSampleRate as number
    : defaultPcmSampleRate,
)

const isPcmSampleRateInvalid = computed(() => {
  const value = pcmSampleRateInput.value
  return typeof value !== 'number' || !Number.isFinite(value) || value <= 0
})

async function setPcmSampleRate(value: number | string | undefined) {
  const parsed = typeof value === 'number'
    ? value
    : typeof value === 'string' && value.trim() !== ''
      ? Number(value)
      : undefined
  pcmSampleRateInput.value = parsed
  if (typeof parsed !== 'number' || !Number.isFinite(parsed) || parsed <= 0)
    return
  await providerStore.patchProviderConfig(providerId, { pcmSampleRate: Math.round(parsed) })
}

const voice = computed({
  get: () => {
    const raw = providers.value[providerId]?.voice as string | undefined | null
    return raw ?? ''
  },
  set: (value) => {
    if (!providers.value[providerId])
      providers.value[providerId] = {}
    providers.value[providerId].voice = value
  },
})

// TODO: use `useRefHistory` for this
// Watch provider config changes to sync local refs (for reset functionality)
watch(
  () => providers.value[providerId],
  (newConfig) => {
    if (newConfig) {
      // Sync speed from voiceSettings or direct speed property
      const config = newConfig as any
      const newSpeed = config.voiceSettings?.speed || config.speed || defaultVoiceSettings.speed
      if (Math.abs(speed.value - newSpeed) > 0.001) // Use small epsilon for float comparison
        speed.value = newSpeed

      // Sync model if property was cleared externally (undefined/null), not when user sets empty string
      if (config.model == null && model.value !== defaultModel)
        model.value = defaultModel

      // Sync voice if property was cleared externally (undefined/null), not when user sets empty string
      if (config.voice == null && voice.value !== defaultVoice)
        voice.value = defaultVoice
    }
    else {
      // Provider config was reset, reset our local refs to defaults
      speed.value = defaultVoiceSettings.speed
      model.value = defaultModel
      voice.value = defaultVoice
      pcmSampleRateInput.value = defaultPcmSampleRate
    }
  },
  { deep: true, immediate: true },
)

// Check if API key is configured
const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)

// Ensure provider config is initialized on mount
onMounted(() => {
  providers.value[providerId] ??= {}
  // Defaults only when unset (null/undefined); empty strings are kept intentionally
  providers.value[providerId].model ??= defaultModel
  providers.value[providerId].voice ??= defaultVoice
})

// Generate speech with OpenAI-compatible parameters
async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean, modelId?: string) {
  const provider = await providersStore.getProviderInstance<SpeechProvider>(providerId)
  if (!provider) {
    throw new Error('Failed to initialize speech provider')
  }

  // Get provider configuration
  const providerConfig = providerStore.getProviderConfig(providerId)

  // Use the reactive model computed property (not a local variable)
  const modelToUse = modelId || model.value || defaultModel

  return await speechStore.speech(
    provider,
    modelToUse,
    input,
    voiceId || voice.value || defaultVoice,
    {
      ...providerConfig,
      ...defaultVoiceSettings,
      speed: speed.value,
    },
  )
}

watch(speed, async () => {
  if (!providers.value[providerId])
    providers.value[providerId] = {}
  providers.value[providerId].speed = speed.value
})

// Use the composable to get validation logic and state
const {
  isValidating,
  isValid,
  validationMessage,
  forceValid,
} = useProviderValidation(providerId)

const apiKeyPlaceholder = computedAsync(async () => {
  const definition = getDefinedProvider(providerId)
  if (!definition?.createProviderConfig)
    return 'sk-...'

  const schema = await definition.createProviderConfig({ t }) as any
  const shape = typeof schema?.shape === 'function' ? schema.shape() : schema?.shape
  const apiKeySchema = shape?.apiKey
  if (!apiKeySchema)
    return 'sk-...'

  const meta = typeof apiKeySchema.meta === 'function' ? apiKeySchema.meta() : undefined
  return typeof meta?.placeholderLocalized === 'string' ? meta.placeholderLocalized : 'sk-...'
}, 'sk-...')
</script>

<template>
  <SpeechProviderSettings
    :provider-id="providerId"
    :default-model="defaultModel"
    :additional-settings="defaultVoiceSettings"
    :placeholder="apiKeyPlaceholder"
  >
    <!-- Voice settings specific to OpenAI Compatible -->
    <template #voice-settings>
      <!-- Model input -->
      <FieldInput
        v-model="model"
        :label="t('settings.pages.providers.provider.common.fields.field.model.label')"
        :description="t('settings.pages.providers.provider.common.fields.field.model.speech-description-manual')"
        placeholder="tts-1"
      />
      <!-- Speed control - common to most providers -->
      <FieldRange
        v-model="speed"
        :label="t('settings.pages.providers.provider.common.fields.field.speed.label')"
        :description="t('settings.pages.providers.provider.common.fields.field.speed.description')"
        :min="0.5"
        :max="2.0" :step="0.01"
      />
      <FieldCheckbox
        :model-value="streamAudio"
        :label="t('settings.pages.providers.provider.openai-compatible.fields.field.stream-audio.label')"
        :description="t('settings.pages.providers.provider.openai-compatible.fields.field.stream-audio.description')"
        @update:model-value="setStreamAudio"
      />
      <FieldCheckbox
        v-if="streamAudio"
        :model-value="streamPcm"
        :label="t('settings.pages.providers.provider.openai-compatible.fields.field.stream-pcm.label')"
        :description="t('settings.pages.providers.provider.openai-compatible.fields.field.stream-pcm.description')"
        @update:model-value="setStreamPcm"
      />
    </template>

    <template #playground>
      <SpeechPlaygroundOpenAICompatible
        v-model:model-value="model"
        v-model:voice="voice as any"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
      />
    </template>

    <!-- Validation Status -->
    <template #advanced-settings>
      <div v-if="streamAudio && streamPcm" :class="['flex', 'flex-col', 'gap-1']">
        <FieldInput
          :model-value="pcmSampleRateInput"
          type="number"
          :label="t('settings.pages.providers.provider.openai-compatible.fields.field.pcm-sample-rate.label')"
          :description="t('settings.pages.providers.provider.openai-compatible.fields.field.pcm-sample-rate.description')"
          :input-class="isPcmSampleRateInvalid ? 'border-red-500! dark:border-red-400! focus:border-red-500! dark:focus:border-red-400!' : undefined"
          placeholder="24000"
          @update:model-value="setPcmSampleRate"
        />
        <p v-if="isPcmSampleRateInvalid" :class="['text-xs', 'text-red-500', 'dark:text-red-400']">
          {{ t('settings.pages.providers.provider.openai-compatible.fields.field.pcm-sample-rate.invalid') }}
        </p>
      </div>
      <Alert v-if="!isValid && isValidating === 0 && validationMessage" tone="danger" :title="t('settings.dialogs.onboarding.validationFailed')">
        <div :class="['whitespace-pre-wrap break-all']">
          {{ validationMessage }}
        </div>
        <template #actions>
          <Button size="sm" color="red" @click="forceValid">
            {{ t('settings.pages.providers.common.continueAnyway') }}
          </Button>
        </template>
      </Alert>
      <Alert v-if="isValid && isValidating === 0" tone="success" :title="t('settings.dialogs.onboarding.validationSuccess')" />
    </template>
  </SpeechProviderSettings>
</template>

<route lang="yaml">
meta:
  layout: settings
  stageTransition:
    name: slide
</route>
