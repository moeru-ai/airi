<script setup lang="ts">
import type { SpeechProviderWithExtraOptions } from '@xsai-ext/providers/utils'

import {
  SpeechPlayground,
  SpeechProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert, Button, FieldCombobox } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { cloneDeep } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const providerId = 'boson-ai-speech'

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)

// The provider lists the speech models of the API, with the highest version first.
const providerModels = computed(() => providersStore.getModelsForProvider(providerId))
const isLoadingModels = computed(() => providersStore.isLoadingModels[providerId] || false)
const modelOptions = computed(() => providerModels.value.map(item => ({ value: item.id, label: item.name })))

// The picked model lives in the provider config, so the Speech module can read
// it. A page without a listed choice uses the first model of the list.
const model = computed(() => {
  const saved = providers.value[providerId]?.model as string | undefined
  const models = providerModels.value
  if (saved && (models.length === 0 || models.some(item => item.id === saved)))
    return saved

  return models[0]?.id || ''
})

// The picked voice lives in the provider config, and the playground binds to
// it. That binding is what makes a choice survive reopening the page, which a
// preview-local selection cannot do.
const voice = computed(() => providers.value[providerId]?.voice as string | undefined || '')

// The provider config store is synchronized between windows. Its actions save
// one field in the leader. A direct write sends the whole store of this window,
// and that can replace newer data from another window.
async function selectModel(value: string | undefined) {
  if (value && value !== model.value)
    await providerStore.setProviderModel(providerId, value)
}

// The API message of a rejected key. Empty selectors do not name this cause.
const keyError = shallowRef<string | null>(null)
const isLoadingCatalogs = shallowRef(false)

// The message of a failed model or voice request. A rejected key causes the
// same failure, so the page shows only the key error in that case.
const catalogError = computed(() => {
  if (!apiKeyConfigured.value || keyError.value)
    return null

  return providersStore.modelLoadError[providerId] || speechStore.voiceCatalogStatus[providerId]?.error || null
})

// The models do not have the same voices. Each voice names its models, so the
// page shows only the voices of the picked model.
const availableVoices = computed(() => {
  return (speechStore.availableVoices[providerId] ?? [])
    .filter(item => !item.compatibleModels || item.compatibleModels.includes(model.value))
})

async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance(providerId) as SpeechProviderWithExtraOptions<string>
  if (!provider) {
    throw new Error(t('settings.pages.providers.provider.boson-ai-speech.errors.provider-initialization-failed'))
  }

  return await speechStore.speech(
    provider,
    model.value,
    input,
    voiceId,
    providerStore.getProviderConfig(providerId),
  )
}

/**
 * Commits the picked voice to the provider config, and mirrors it into the
 * Speech module when that module already uses this provider. The module owns
 * the active selection, so a page for another provider must not take it over.
 */
async function selectVoice(value: string) {
  if (value !== voice.value)
    await providerStore.patchProviderConfig(providerId, { voice: value })
  if (speechStore.activeSpeechProvider !== providerId)
    return

  // The Speech module can use another model than this page. It must not get a
  // voice that its model does not have.
  const picked = availableVoices.value.find(item => item.id === value)
  if (picked?.compatibleModels && !picked.compatibleModels.includes(speechStore.activeSpeechModel))
    return

  // An unchanged model keeps the leader from clearing the voice it then sets.
  await speechStore.selectProviderModel(providerId, speechStore.activeSpeechModel, value)
}

let catalogLoadSequence = 0

async function loadCatalogsWhenConfigured() {
  const sequence = ++catalogLoadSequence
  keyError.value = null

  const providerConfig = providerStore.getProviderConfig(providerId)
  if (!String(providerConfig?.apiKey ?? '').trim())
    return

  isLoadingCatalogs.value = true
  try {
    // Clone nested reactive values before the synchronized action sends its arguments.
    const validation = await providersStore.validateProviderConfig(providerId, cloneDeep(providerConfig))
    // A newer load owns the page state.
    if (sequence !== catalogLoadSequence)
      return

    if (!validation.valid) {
      keyError.value = validation.reason
      return
    }

    await providersStore.fetchModelsForProvider(providerId)
    await speechStore.loadVoicesForProvider(providerId)
  }
  finally {
    if (sequence === catalogLoadSequence)
      isLoadingCatalogs.value = false
  }
}

// The API lists the models and the voices that the key can use, so both
// catalogs depend on the key. The page must also load them on mount, because a
// saved key does not change after a reload.
watchDebounced([
  () => providers.value[providerId]?.apiKey,
  () => providers.value[providerId]?.baseUrl,
], loadCatalogsWhenConfigured, {
  debounce: 500,
  immediate: true,
})
</script>

<template>
  <SpeechProviderSettings :provider-id="providerId">
    <template #basic-settings>
      <Alert
        v-if="keyError"
        tone="danger"
        live="polite"
        :title="t('settings.pages.providers.provider.boson-ai-speech.errors.api-key-rejected')"
      >
        {{ keyError }}
      </Alert>
    </template>

    <template #voice-settings>
      <Alert
        v-if="catalogError"
        tone="danger"
        live="polite"
        :title="t('settings.pages.providers.provider.boson-ai-speech.errors.catalog-load-failed')"
      >
        {{ catalogError }}
        <template #actions>
          <Button size="sm" :loading="isLoadingCatalogs" @click="loadCatalogsWhenConfigured">
            {{ t('settings.pages.providers.provider.boson-ai-speech.catalog.retry') }}
          </Button>
        </template>
      </Alert>
      <FieldCombobox
        :model-value="model"
        :options="modelOptions"
        :label="t('settings.pages.providers.provider.boson-ai-speech.fields.field.model.label')"
        :description="t('settings.pages.providers.provider.boson-ai-speech.fields.field.model.description')"
        :placeholder="t('settings.pages.providers.provider.boson-ai-speech.fields.field.model.placeholder')"
        :disabled="isLoadingModels || modelOptions.length === 0"
        @update:model-value="selectModel"
      />
    </template>

    <template #playground>
      <SpeechPlayground
        :available-voices="availableVoices"
        :voice="voice"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
        :default-text="t('settings.pages.providers.provider.boson-ai-speech.playground.default-text')"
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
