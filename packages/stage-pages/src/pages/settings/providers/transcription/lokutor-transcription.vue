<script setup lang="ts">
import type { TranscriptionProviderWithExtraOptions } from '@xsai-ext/providers/utils'

import { errorMessageFrom } from '@moeru/std'
import {
  TranscriptionPlayground,
  TranscriptionProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useHearingStore } from '@proj-airi/stage-ui/stores/modules/hearing'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const hearingStore = useHearingStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

const providerId = 'lokutor-transcription'
// Lokutor recognizes speech with one model. The API takes the OpenAI model name.
const defaultModel = 'whisper-1'

const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)

// Why the settings were rejected (a base URL without its trailing slash, for
// example). The Hearing module leaves out a rejected provider, so the page has
// to say what to fix. The store clears the reason when a check passes.
const configError = computed(() => providersStore.providerRuntimeState[providerId]?.validationReason || null)

// TranscriptionProviderSettings writes the credentials but not the provider's
// status, so without a check here Lokutor stays `unconfigured` and the Hearing
// module does not offer it. Validation caches on the credential hash, so an
// extra run is free. A saved key does not change after a reload, so it also
// runs on mount.
watchDebounced([
  () => providers.value[providerId]?.apiKey,
  () => providers.value[providerId]?.baseUrl,
], async () => {
  try {
    await providersStore.validateProvider(providerId)
  }
  catch (error) {
    console.error('Failed to validate Lokutor transcription provider:', errorMessageFrom(error))
  }
}, {
  debounce: 500,
  immediate: true,
})

async function handleGenerateTranscription(file: File) {
  const provider = await providersStore.getProviderInstance<TranscriptionProviderWithExtraOptions<string, Record<string, unknown>>>(providerId)
  if (!provider) {
    throw new Error(t('settings.pages.providers.provider.lokutor.errors.provider-initialization-failed'))
  }

  return await hearingStore.transcription(
    providerId,
    provider,
    defaultModel,
    file,
    'json',
  )
}
</script>

<template>
  <TranscriptionProviderSettings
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
      <TranscriptionPlayground
        :generate-transcription="handleGenerateTranscription"
        :api-key-configured="apiKeyConfigured"
      />
    </template>
  </TranscriptionProviderSettings>
</template>

<route lang="yaml">
  meta:
    layout: settings
    stageTransition:
      name: slide
  </route>
