<script setup lang="ts">
import type { SpeechProvider } from '@proj-airi/provider-inference'
import type { VoiceInfo } from '@proj-airi/stage-ui/stores/providers/provider'

import {
  SpeechPlayground,
  SpeechProviderSettings,
} from '@proj-airi/stage-ui/components'
import { useProviderValidation } from '@proj-airi/stage-ui/composables/use-provider-validation'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Alert, Button, FieldCombobox } from '@proj-airi/ui'
import { watchDebounced } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const providerId = 'aniwaffle'
// Flash suits everyday conversation at a lower cost than Mono.
const defaultModel = 'waffle:0.1-flash-preview'
// Most built-in voices speak Japanese, so the sample text is Japanese in every locale.
const defaultText = 'こんにちは！今日もいっしょにお話ししようね。'

// The API ignores speed and pitch. Tags in the text direct the delivery.
const defaultVoiceSettings = {}

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

const apiKeyConfigured = computed(() => !!(providers.value[providerId]?.apiKey as string | undefined)?.trim())

const model = computed(() => providers.value[providerId]?.model as string | undefined || defaultModel)

/** The provider config is synchronized, so edits go through the actions of its store. */
async function setModel(value: string | number | undefined) {
  if (typeof value !== 'string')
    return
  await providerStore.setProviderModel(providerId, value)
}

const modelOptions = computed(() => providersStore.getModelsForProvider(providerId)
  .map(item => ({ value: item.id, label: item.name })))

// The picked voice lives in the provider config next to the model, so it
// survives reopening the page.
const voice = computed(() => providers.value[providerId]?.voice as string | undefined || '')

// A stable empty list keeps the computed value stable while the catalog loads.
const emptyVoices: VoiceInfo[] = []
Object.freeze(emptyVoices)

const availableVoices = computed(() => speechStore.availableVoices[providerId] ?? emptyVoices)

const voiceCatalogStatus = computed(() => speechStore.voiceCatalogStatus[providerId])

// A new request clears the error in the store. The alert keeps the last reason
// until that request ends, so the retry button can show its progress.
const voiceCatalogError = ref<string | null>(null)
watch(voiceCatalogStatus, (status) => {
  if (!status?.loading)
    voiceCatalogError.value = status?.error ?? null
}, { immediate: true })

const modelsLoading = computed(() => providersStore.isLoadingModels[providerId] ?? false)
const modelCatalogError = ref<string | null>(null)
watch([modelsLoading, () => providersStore.modelLoadError[providerId]], ([loading, error]) => {
  if (!loading)
    modelCatalogError.value = error ?? null
}, { immediate: true })

// The check result shows under the key. A rejected key otherwise leaves only an empty voice list.
const { isValidating, isValid, validationMessage, forceValid } = useProviderValidation(providerId)

async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance(providerId) as SpeechProvider
  if (!provider)
    throw new Error(t('settings.pages.providers.provider.aniwaffle.errors.provider-initialization-failed'))

  return await speechStore.speech(
    provider,
    model.value,
    input,
    voiceId,
    {
      ...providerStore.getProviderConfig(providerId),
      ...defaultVoiceSettings,
    },
  )
}

/**
 * Commits the picked voice to the provider config. When the Speech module uses
 * this provider, it also takes the voice there.
 */
async function selectVoice(value: string) {
  await providerStore.patchProviderConfig(providerId, { voice: value })
  if (speechStore.activeSpeechProvider !== providerId)
    return

  await speechStore.selectProviderModel(providerId, speechStore.activeSpeechModel, value)
}

async function loadCatalogs() {
  await Promise.all([
    providersStore.fetchModelsForProvider(providerId),
    speechStore.loadVoicesForProvider(providerId),
  ])
}

/** Accepts the settings without a passed check and loads the catalogs again. */
async function continueAnyway() {
  forceValid()
  await loadCatalogs()
}

async function loadCatalogsWhenConfigured() {
  if (!apiKeyConfigured.value)
    return

  // The Speech module reads the model from the config, so the shown default is saved too.
  // A config change runs the key check again. A save after "Continue anyway" would undo that choice.
  await providerStore.setProviderModelIfUnset(providerId, defaultModel)
  await loadCatalogs()
}

// A saved key does not change after a reload, so the catalogs load on mount too.
watchDebounced([
  () => providers.value[providerId]?.apiKey,
  () => providers.value[providerId]?.baseUrl,
], loadCatalogsWhenConfigured, {
  debounce: 500,
  immediate: true,
})
</script>

<template>
  <SpeechProviderSettings
    :provider-id="providerId"
    :default-model="defaultModel"
    :additional-settings="defaultVoiceSettings"
    placeholder="awp_..."
  >
    <template #basic-settings>
      <FieldCombobox
        :model-value="model"
        :options="modelOptions"
        :label="t('settings.pages.providers.provider.aniwaffle.fields.field.model.label')"
        :description="t('settings.pages.providers.provider.aniwaffle.fields.field.model.description')"
        :placeholder="t('settings.pages.providers.provider.aniwaffle.fields.field.model.placeholder')"
        layout="horizontal"
        @update:model-value="setModel"
      />
      <Alert v-if="isValid && modelCatalogError" tone="danger" :title="t('settings.pages.modules.consciousness.sections.section.provider-model-selection.error')">
        <div :class="['whitespace-pre-wrap break-all']">
          {{ modelCatalogError }}
        </div>
        <template #actions>
          <Button size="sm" :loading="modelsLoading" @click="loadCatalogs">
            {{ t('settings.pages.providers.catalog.edit.config.retry') }}
          </Button>
        </template>
      </Alert>
      <Alert v-if="!isValid && isValidating === 0 && validationMessage" tone="danger" :title="t('settings.dialogs.onboarding.validationFailed')">
        <div :class="['whitespace-pre-wrap break-all']">
          {{ validationMessage }}
        </div>
        <template #actions>
          <Button size="sm" color="red" @click="continueAnyway">
            {{ t('settings.pages.providers.common.continueAnyway') }}
          </Button>
        </template>
      </Alert>
    </template>

    <template #playground>
      <SpeechPlayground
        :available-voices="availableVoices"
        :voice="voice"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
        :voices-loading="voiceCatalogStatus?.loading ?? false"
        hide-ssml
        :default-text="defaultText"
        @update:voice="selectVoice"
      >
        <!-- A rejected key also fails the voice request. The alert under the key already gives that reason. -->
        <Alert
          v-if="isValid && voiceCatalogError"
          tone="danger"
          :title="t('settings.pages.modules.speech.sections.section.provider-voice-selection.load_error')"
          :class="['mt-4']"
        >
          <div :class="['whitespace-pre-wrap break-all']">
            {{ voiceCatalogError }}
          </div>
          <template #actions>
            <Button size="sm" :loading="voiceCatalogStatus?.loading" @click="loadCatalogs">
              {{ t('settings.pages.providers.catalog.edit.config.retry') }}
            </Button>
          </template>
        </Alert>
      </SpeechPlayground>
    </template>
  </SpeechProviderSettings>
</template>

<route lang="yaml">
  meta:
    layout: settings
    stageTransition:
      name: slide
  </route>
