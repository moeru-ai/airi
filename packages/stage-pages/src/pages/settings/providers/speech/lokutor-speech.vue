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
import { Alert, Button } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { cloneDeep } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, ref } from 'vue'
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

// No speed control: Lokutor accepts `speed` but its current voice model speaks at its own pace.

// The picked voice lives in the provider config, so it survives reopening the page.
// It is read here and written only by selectVoice.
const voice = computed(() => providers.value[providerId]?.voice as string | undefined || '')

// A stable empty list keeps the computed value stable when the provider has no
// voice catalog yet. A new array on each read causes extra UI updates.
const emptyVoices: VoiceInfo[] = []
Object.freeze(emptyVoices)

const availableVoices = computed(() => {
  return speechStore.availableVoices[providerId] ?? emptyVoices
})

// The store keeps a failed catalog request's message here; without it the
// playground only says a voice is required.
const voicesLoading = computed(() => speechStore.voiceCatalogStatus[providerId]?.loading ?? false)
const voiceCatalogError = computed(() => speechStore.voiceCatalogStatus[providerId]?.error ?? null)

// Why the settings were rejected (a base URL without its trailing slash, for
// example), so the page can say how to fix them instead of only asking for a voice.
const configError = ref<string | null>(null)

async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance<SpeechProvider>(providerId)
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
  // The playground also emits when the bound prop changes, so a replicated
  // snapshot (possibly older than the leader's) comes back here as an update.
  // That value is already the saved one: saving it again could undo a newer pick.
  if (value === voice.value)
    return
  // Save through the leader-owned action. A follower window that changes the
  // replicated config directly sends its whole store, which can be older than
  // the leader's and undo newer credentials.
  if (!await providerStore.patchProviderConfig(providerId, { voice: value }))
    return
  // The leader checks the active provider. This window's copy can be older, and
  // the leader may have moved Speech to another provider since.
  await speechStore.selectProviderVoice(providerId, value)
}

async function loadVoicesWhenConfigured() {
  const providerConfig = providerStore.getProviderConfig(providerId)
  // Clone nested reactive values before the synchronized action sends its arguments.
  const configSnapshot = cloneDeep(providerConfig)
  const result = await providersStore.validateProviderConfig(providerId, configSnapshot)
  if (result.valid) {
    configError.value = null
    await speechStore.loadVoicesForProvider(providerId)
  }
  else {
    configError.value = result.reason || null
    console.error('Failed to validate provider config')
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
    <template #playground>
      <Alert
        v-if="apiKeyConfigured && configError"
        tone="danger"
        :title="t('settings.pages.providers.provider.lokutor.errors.config-invalid')"
      >
        <div :class="['whitespace-pre-wrap break-all']">
          {{ configError }}
        </div>
      </Alert>
      <Alert
        v-else-if="voiceCatalogError && !voicesLoading"
        tone="danger"
        :title="t('settings.pages.providers.provider.lokutor.errors.voices-load-failed')"
      >
        <div :class="['whitespace-pre-wrap break-all']">
          {{ voiceCatalogError }}
        </div>
        <template #actions>
          <Button size="sm" color="red" @click="loadVoicesWhenConfigured">
            {{ t('settings.dialogs.onboarding.retry') }}
          </Button>
        </template>
      </Alert>
      <SpeechPlayground
        :available-voices="availableVoices"
        :voice="voice"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
        :voices-loading="voicesLoading"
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
