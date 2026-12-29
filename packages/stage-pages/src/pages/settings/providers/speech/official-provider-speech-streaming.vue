<script setup lang="ts">
import { isFluxPurchaseDisabled } from '@proj-airi/stage-shared'
import {
  ProviderSettingsContainer,
  ProviderSettingsLayout,
  SpeechPlayground,
} from '@proj-airi/stage-ui/components'
import { selectProviderMetadata, streamingSynthesize } from '@proj-airi/stage-ui/libs'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { Callout, ComboboxSelect } from '@proj-airi/ui'
import { computedAsync } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

const router = useRouter()
const { t } = useI18n()
const authStore = useAuthStore()
const providersStore = useProviderStore()
const providerConfigStore = useProviderConfigStore()
const speechStore = useSpeechStore()
const { isAuthenticated, credits, needsLogin } = storeToRefs(authStore)

const providerId = 'official-provider-speech-streaming'
const providerMetadata = computedAsync(() => selectProviderMetadata(
  providersStore.getProviderDefinition(providerId),
  t,
  { id: providerId },
))
const fluxPurchaseDisabled = isFluxPurchaseDisabled()

const providerConfig = computed(() => providerConfigStore.getProviderConfig(providerId))

// Model picker. The catalog and the default model id both come from the
// server's `/api/v1/audio/models/streaming` response (operator-controlled
// via `UNSPEECH_UPSTREAM.streaming`); no client-side hardcoded defaults so
// adding ICL / other backends doesn't need a UI release.
const providerModels = computed(() => providersStore.getModelsForProvider(providerId))
const modelsLoading = computed(() => providersStore.isLoadingModels[providerId] || false)
const serverDefaultModel = shallowRef<string | null>(null)
const streamingAvailable = shallowRef(false)
const model = computed(() => (providerConfig.value?.model as string | undefined) ?? serverDefaultModel.value ?? '')
const modelOptions = computed(() => providerModels.value.map(m => ({ label: m.name, value: m.id })))

const availableVoices = computed(() => speechStore.availableVoices[providerId] || [])
const voicesLoading = shallowRef(false)

async function setModel(value: string | number | undefined) {
  if (typeof value !== 'string')
    return
  await providerConfigStore.setProviderModel(providerId, value)
}

async function loadVoices() {
  voicesLoading.value = true
  try {
    await speechStore.loadVoicesForProvider(providerId, model.value)
  }
  finally {
    voicesLoading.value = false
  }
}

watch(isAuthenticated, async (authenticated, _, onCleanup) => {
  let active = true
  onCleanup(() => active = false)
  if (!authenticated) {
    streamingAvailable.value = false
    serverDefaultModel.value = null
    return
  }

  await providersStore.initializeProvider(providerId)
  if (!active)
    return

  const catalog = await providersStore.fetchModelsForProvider(providerId)
  if (!active)
    return

  // An absent value means that discovery failed before the server returned an
  // authoritative state. Keep the last configured state and availability
  // override so a transient request failure cannot hide the provider.
  if (catalog.available === undefined) {
    // Discovery did not produce a new authoritative state. Reuse the state
    // returned by the leader so a late follower snapshot cannot disable
    // model-scoped voice loading for the rest of this page mount.
    streamingAvailable.value = catalog.lastKnownAvailable === true
    return
  }

  const available = catalog.available
  await providersStore.setProviderAvailabilityOverride(providerId, available)
  if (!active)
    return

  if (!available) {
    await providersStore.setProviderUnconfigured(providerId)
    return
  }

  await providersStore.forceProviderConfigured(providerId)
  if (!active)
    return

  streamingAvailable.value = true

  // If the operator did not curate a default server-side, fall back to the
  // first model in the same catalog response. Do not read synchronized model
  // state here because its follower snapshot can arrive after the action.
  serverDefaultModel.value = catalog.defaultModel ?? catalog.models[0]?.id ?? null
  if (serverDefaultModel.value)
    await providerConfigStore.setProviderModelIfUnset(providerId, serverDefaultModel.value)
}, { immediate: true })

// Volcengine TTS 1.0 and 2.0 ship different voice catalogues (mars/moon/ICL
// vs uranus/saturn; see unspeech voices.go). Re-fetch on model change so the
// list switches accordingly.
watch([isAuthenticated, streamingAvailable, model], async ([authenticated, available, selectedModel]) => {
  if (!authenticated || !available || !selectedModel)
    return
  await loadVoices()
}, { immediate: true })

// Synthesize via the streaming session helper. The page uses the SAME
// transport the runtime pipeline uses (ws → API proxy → unspeech
// bridge → Volcengine v3 bidirectional) so the preview faithfully
// represents what the user hears in actual chat. The session is opened
// per-preview because there's no LLM token stream here — we just send
// one `text` frame containing the static preview prompt.
async function handleGenerateSpeech(input: string, voiceId: string, _useSSML: boolean): Promise<ArrayBuffer> {
  const requestedModel = model.value
  if (!requestedModel)
    throw new Error('No streaming TTS model selected and server returned no default')
  // `model` looks like `volcengine/seed-tts-2.0`. The trailing path is
  // forwarded as Volcengine's `api_resource_id` so the upstream knows which
  // model variant to use; matches the wiring in `Stage.vue`. We require the
  // `<backend>/<resource>` shape and refuse anything else — silently picking
  // a fallback resource id hides config drift.
  const slashIndex = requestedModel.indexOf('/')
  if (slashIndex < 0)
    throw new Error(`Streaming model id missing backend prefix: ${requestedModel}`)
  const apiResourceId = requestedModel.slice(slashIndex + 1)
  const result = await streamingSynthesize({
    model: requestedModel,
    voice: voiceId,
    input,
    extraBody: {
      api_resource_id: apiResourceId,
      audio: { sample_rate: 24000, bit_rate: 64000 },
    },
  })
  return result.audio
}

function handleLogin() {
  needsLogin.value = true
}
</script>

<template>
  <ProviderSettingsLayout
    v-if="providerMetadata"
    :provider-name="providerMetadata?.localizedName"
    :provider-icon-color="providerMetadata?.iconColor"
    :on-back="() => router.back()"
  >
    <ProviderSettingsContainer>
      <div v-if="!isAuthenticated" class="flex flex-col gap-4">
        <Callout theme="primary">
          <template #label>
            {{ t('settings.pages.providers.provider.official.speech-streaming-title') }}
          </template>
          <div class="flex flex-col gap-3">
            <p>{{ t('settings.dialogs.onboarding.loginPrompt') }}</p>
            <button
              type="button"
              :class="[
                'w-fit',
                'rounded-lg',
                'bg-primary-500',
                'px-4 py-2',
                'text-white',
                'transition-colors',
                'active:scale-95',
                'hover:bg-primary-600',
              ]"
              @click="handleLogin"
            >
              {{ t('settings.dialogs.onboarding.loginAction') }}
            </button>
          </div>
        </Callout>
      </div>

      <div v-else class="flex flex-col gap-6">
        <div
          :class="[
            'rounded-xl',
            'bg-neutral-100/50 backdrop-blur-sm',
            'p-6',
            'dark:bg-neutral-800/50',
          ]"
        >
          <div class="flex items-center justify-between">
            <div class="flex flex-col gap-1">
              <span
                :class="[
                  'text-sm text-neutral-500 font-medium tracking-wider uppercase',
                  'dark:text-neutral-400',
                ]"
              >
                {{ t('settings.dialogs.onboarding.flux') }}
              </span>
              <span
                :class="[
                  'text-3xl text-primary-600 font-bold',
                  'dark:text-primary-400',
                ]"
              >
                {{ credits }}
              </span>
            </div>
            <button
              v-if="!fluxPurchaseDisabled"
              type="button"
              :class="[
                'rounded-full',
                'bg-primary-500/10',
                'px-6 py-2',
                'text-sm text-primary-600 font-semibold',
                'transition-all',
                'dark:bg-primary-400/10 dark:text-primary-400',
                'hover:bg-primary-500 hover:text-white',
                'dark:hover:bg-primary-400 dark:hover:text-neutral-900',
              ]"
              @click="router.push('/settings/flux')"
            >
              {{ t('settings.dialogs.onboarding.buyFlux') }}
            </button>
          </div>
        </div>

        <div
          :class="[
            'border border-neutral-200/50 rounded-xl',
            'p-4',
            'dark:border-neutral-700/50',
          ]"
        >
          <div class="flex items-center gap-3">
            <div
              :class="[
                'h-2 w-2',
                'animate-pulse',
                'rounded-full',
                'bg-green-500',
              ]"
            />
            <span class="text-sm text-neutral-600 dark:text-neutral-300">
              {{ t('settings.pages.providers.provider.common.status.valid') }}
            </span>
          </div>
        </div>

        <div class="space-y-3">
          <Callout :label="t('settings.pages.providers.provider.common.fields.field.model.label')">
            <p>{{ t('settings.pages.providers.provider.official-provider-speech-streaming.fields.field.model.description') }}</p>
          </Callout>
          <ComboboxSelect
            :model-value="model"
            :options="modelOptions"
            :disabled="modelsLoading || !providerConfig"
            :placeholder="t('settings.pages.providers.provider.common.fields.field.model.placeholder')"
            @update:model-value="setModel"
          />
        </div>

        <SpeechPlayground
          :available-voices="availableVoices"
          :generate-speech="handleGenerateSpeech"
          :api-key-configured="true"
          :voices-loading="voicesLoading"
        />
      </div>
    </ProviderSettingsContainer>
  </ProviderSettingsLayout>
  <div v-else class="p-8 text-center text-neutral-500">
    {{ t('settings.pages.providers.provider.common.unavailable') }}
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  stageTransition:
    name: slide
</route>
