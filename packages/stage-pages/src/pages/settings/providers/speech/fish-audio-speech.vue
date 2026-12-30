<script setup lang="ts">
import type { SpeechProvider } from '@proj-airi/provider-inference'
import type { VoiceInfo } from '@proj-airi/stage-ui/stores/providers/provider'

import {
  SpeechPlayground,
  SpeechProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert, FieldCombobox, FieldInput } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { cloneDeep } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const providerId = 'fish-audio-speech'
const defaultModel = 's2.1-pro'

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)
const voiceCatalogStatus = computed(() => speechStore.voiceCatalogStatus[providerId])

const model = computed({
  get: () => providers.value[providerId]?.model as string | undefined || defaultModel,
  set: value => void saveSelection({ model: value }),
})
const modelOptions = [
  { value: 's2.1-pro', label: 'S2.1 Pro' },
  { value: 's2-pro', label: 'S2 Pro' },
  { value: 'drama-3', label: 'Drama 3' },
]
const voice = computed(() => providers.value[providerId]?.voice as string | undefined || '')

/** Saves the model or the voice. The Speech module gets it only when it already uses this provider. */
async function saveSelection(selection: { model?: string, voice?: string }) {
  // Replies need a saved model too, so a voice change also saves the default model.
  await providerStore.patchProviderConfig(providerId, { model: model.value, ...selection })
  if (speechStore.activeSpeechProvider !== providerId)
    return
  await speechStore.selectProviderModel(
    providerId,
    selection.model ?? speechStore.activeSpeechModel,
    selection.voice ?? speechStore.activeSpeechVoiceId,
  )
}

const latency = computed({
  get: () => providers.value[providerId]?.latency as string | undefined || 'balanced',
  set: value => void providerStore.patchProviderConfig(providerId, { latency: value }),
})

const latencyOptions = computed(() => [
  { value: 'low', label: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.options.low') },
  { value: 'balanced', label: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.options.balanced') },
  { value: 'normal', label: t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.options.normal') },
])

// The catalog holds only the voices of the account. The playground replaces a selection that is not in its list,
// so a pasted ID gets an entry of its own.
const playgroundVoices = computed<VoiceInfo[]>(() => {
  const voices = speechStore.getVoicesForProvider(providerId)
  if (!voice.value || voices.some(({ id }) => id === voice.value))
    return voices
  return [{ id: voice.value, name: voice.value, provider: providerId, languages: [] }, ...voices]
})

// The field keeps a draft, because each part of a typed ID is not a voice. The `change` event commits it.
const voiceIdDraft = ref(voice.value)
watch(voice, (value, previous) => {
  // The playground selects the first voice when the catalog arrives. That selection must not replace an ID that
  // the user still types.
  if (voiceIdDraft.value === previous)
    voiceIdDraft.value = value
})

async function commitVoiceId() {
  const value = voiceIdDraft.value.trim()
  // An empty field selects no voice, so it returns to the selected one.
  voiceIdDraft.value = value || voice.value
  if (value)
    await saveSelection({ voice: value })
}

async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance<SpeechProvider>(providerId)
  if (!provider)
    throw new Error(t('settings.pages.providers.provider.fish-audio-speech.errors.provider-initialization-failed'))

  return await speechStore.speech(
    provider,
    model.value,
    input,
    voiceId,
    providerStore.getProviderConfig(providerId),
  )
}

async function loadVoicesWhenConfigured() {
  // Clone nested reactive values before the synchronized action sends its arguments.
  const configSnapshot = cloneDeep(providerStore.getProviderConfig(providerId))
  if ((await providersStore.validateProviderConfig(providerId, configSnapshot)).valid)
    await speechStore.loadVoicesForProvider(providerId)
}

// `SpeechProviderSettings` loads the voices on mount, but not after the user changes the key or the URL.
watchDebounced([
  () => providers.value[providerId]?.apiKey,
  () => providers.value[providerId]?.baseUrl,
], loadVoicesWhenConfigured, {
  debounce: 500,
})
</script>

<template>
  <SpeechProviderSettings :provider-id="providerId">
    <template #basic-settings>
      <FieldCombobox
        v-model="model"
        :options="modelOptions"
        :label="t('settings.pages.providers.provider.common.fields.field.model.label')"
        :description="t('settings.pages.providers.provider.fish-audio-speech.fields.field.model.description')"
        :placeholder="t('settings.pages.providers.provider.common.fields.field.model.placeholder')"
        layout="horizontal"
      />
    </template>

    <template #voice-settings>
      <FieldInput
        v-model="voiceIdDraft"
        type="text"
        :label="t('settings.pages.providers.provider.fish-audio-speech.fields.field.voice-id.label')"
        :description="t('settings.pages.providers.provider.fish-audio-speech.fields.field.voice-id.description')"
        :placeholder="t('settings.pages.providers.provider.fish-audio-speech.fields.field.voice-id.placeholder')"
        @change="commitVoiceId"
      />
      <FieldCombobox
        v-model="latency"
        :options="latencyOptions"
        :label="t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.label')"
        :description="t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.description')"
        :placeholder="t('settings.pages.providers.provider.fish-audio-speech.fields.field.latency.placeholder')"
        layout="horizontal"
      />
    </template>

    <template #playground>
      <Alert
        v-if="apiKeyConfigured && voiceCatalogStatus?.error"
        tone="danger"
        :title="t('settings.pages.modules.speech.sections.section.provider-voice-selection.load_error')"
        :class="['mb-4']"
      >
        <pre :class="['whitespace-pre-wrap break-all']">{{ voiceCatalogStatus.error }}</pre>
      </Alert>
      <SpeechPlayground
        :available-voices="playgroundVoices"
        :voice="voice"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
        :voices-loading="voiceCatalogStatus?.loading"
        :default-text="t('settings.pages.providers.provider.fish-audio-speech.playground.default-text')"
        @update:voice="value => saveSelection({ voice: value })"
      />
    </template>
  </SpeechProviderSettings>
</template>

<route lang="yaml">
  meta:
    layout: settings
    stageTransition:
      name: slide
  </route>
