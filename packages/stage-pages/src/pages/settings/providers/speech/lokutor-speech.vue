<script setup lang="ts">
import type { VoiceInfo } from '@proj-airi/stage-ui/stores/providers/provider'
import type { SpeechProviderWithExtraOptions } from '@xsai-ext/providers/utils'

import {
  SpeechPlayground,
  SpeechProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { FieldRange } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { cloneDeep } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const providerId = 'lokutor-speech'
// Lokutor serves every voice and language with one model.
const defaultModel = 'tts-1'

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)

// The speed lives in the provider config. The playground and the Speech module
// both send the config, so both use the same speed.
const speed = computed({
  get: () => providers.value[providerId]?.speed as number | undefined ?? 1.0,
  set: (value: number) => {
    if (!providers.value[providerId])
      return
    providers.value[providerId].speed = value
  },
})

// The picked voice lives in the provider config, so it survives reopening the page.
const voice = computed({
  get: () => providers.value[providerId]?.voice as string | undefined || '',
  set: (value: string) => {
    if (!providers.value[providerId])
      return
    providers.value[providerId].voice = value
  },
})

// A stable empty list keeps the computed value stable when the provider has no
// voice catalog yet. A new array on each read causes extra UI updates.
const emptyVoices: VoiceInfo[] = []
Object.freeze(emptyVoices)

const availableVoices = computed(() => {
  return speechStore.availableVoices[providerId] ?? emptyVoices
})

async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance(providerId) as SpeechProviderWithExtraOptions<string>
  if (!provider) {
    throw new Error(t('settings.pages.providers.provider.lokutor.errors.provider-initialization-failed'))
  }

  const providerConfig = providerStore.getProviderConfig(providerId)

  return await speechStore.speech(
    provider,
    defaultModel,
    input,
    voiceId,
    {
      ...providerConfig,
    },
  )
}

/**
 * Commits the picked voice to the provider config, and mirrors it into the
 * Speech module when that module already uses this provider. The module owns
 * the active selection, so a page for another provider must not take it over.
 */
async function selectVoice(value: string) {
  voice.value = value
  if (speechStore.activeSpeechProvider !== providerId)
    return

  // An unchanged model keeps the leader from clearing the voice it then sets.
  await speechStore.selectProviderModel(providerId, speechStore.activeSpeechModel, value)
}

async function loadVoicesWhenConfigured() {
  const providerConfig = providerStore.getProviderConfig(providerId)
  // Clone nested reactive values before the synchronized action sends its arguments.
  const configSnapshot = cloneDeep(providerConfig)
  if ((await providersStore.validateProviderConfig(providerId, configSnapshot)).valid) {
    await speechStore.loadVoicesForProvider(providerId)
  }
  else {
    console.error('Failed to validate provider config', providerConfig)
  }
}

// A saved key does not change after a reload, so the watcher must run on mount.
watchDebounced([
  () => providers.value[providerId]?.apiKey,
  () => providers.value[providerId]?.baseUrl,
], loadVoicesWhenConfigured, {
  debounce: 500,
  immediate: true,
})
</script>

<template>
  <SpeechProviderSettings
    :provider-id="providerId"
    :default-model="defaultModel"
  >
    <template #voice-settings>
      <FieldRange
        v-model="speed"
        :label="t('settings.pages.providers.provider.common.fields.field.speed.label')"
        :description="t('settings.pages.providers.provider.common.fields.field.speed.description')"
        :min="0.5"
        :max="2.0" :step="0.01"
      />
    </template>

    <template #playground>
      <SpeechPlayground
        :available-voices="availableVoices"
        :voice="voice"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
        :default-text="t('settings.pages.providers.provider.lokutor.playground.default-text')"
        @update:voice="selectVoice"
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
