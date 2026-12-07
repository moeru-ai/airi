<script setup lang="ts">
import type { VoiceInfo } from '@proj-airi/stage-ui/stores/providers/provider'
import type { SpeechProviderWithExtraOptions } from '@xsai-ext/providers/utils'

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
import { cloneDeep } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()

const providerId = 'aniwaffle'
// Flash starts speaking first, which suits a conversation.
const defaultModel = 'waffle:0.1-flash-preview'
// Waffle voices speak Japanese, so the sample text is Japanese in every locale.
const defaultText = 'こんにちは！今日もいっしょにお話ししようね。'

// The API ignores speed and pitch. Tags in the text direct the delivery.
const defaultVoiceSettings = {}

const speechStore = useSpeechStore()
const providersStore = useProviderStore()
const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

const apiKeyConfigured = computed(() => !!providers.value[providerId]?.apiKey)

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

// The check result shows under the key. A rejected key otherwise leaves only an empty voice list.
const { isValidating, isValid, validationMessage, forceValid } = useProviderValidation(providerId)

async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean) {
  const provider = await providersStore.getProviderInstance(providerId) as SpeechProviderWithExtraOptions<string>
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

async function loadCatalogsWhenConfigured() {
  // Clone nested reactive values before the synchronized action sends its arguments.
  const configSnapshot = cloneDeep(providerStore.getProviderConfig(providerId))
  if (!(await providersStore.validateProviderConfig(providerId, configSnapshot)).valid)
    return

  // The Speech module reads the model from the config, so the shown default is saved too.
  await providerStore.setProviderModelIfUnset(providerId, defaultModel)
  await Promise.all([
    providersStore.fetchModelsForProvider(providerId),
    speechStore.loadVoicesForProvider(providerId),
  ])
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
    </template>

    <template #playground>
      <SpeechPlayground
        :available-voices="availableVoices"
        :voice="voice"
        :generate-speech="handleGenerateSpeech"
        :api-key-configured="apiKeyConfigured"
        :voices-loading="speechStore.voiceCatalogStatus[providerId]?.loading ?? false"
        :default-text="defaultText"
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
