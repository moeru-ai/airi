<script setup lang="ts">
import { ProviderBasicSettings, ProviderSettingsContainer, ProviderSettingsLayout } from '@proj-airi/stage-ui/components'
import { useVoiceController } from '@proj-airi/stage-ui/composables/audio/voice-controller'
import { selectProviderMetadata } from '@proj-airi/stage-ui/libs'
import { useHearingStore } from '@proj-airi/stage-ui/stores/modules/hearing'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { useSettingsAudioDevice } from '@proj-airi/stage-ui/stores/settings'
import { Alert, Button, FieldCheckbox, FieldCombobox } from '@proj-airi/ui'
import { computedAsync } from '@vueuse/core'
import { storeToRefs } from 'pinia'
import { computed, onMounted, ref } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

const providerId = 'browser-web-speech-api'
const { t, locale } = useI18n()
const router = useRouter()

const providersStore = useProviderStore()

const providerStore = useProviderConfigStore()
const { configs: providers } = storeToRefs(providerStore)

onMounted(async () => {
  await providersStore.initializeProvider(providerId)
})

const providerMetadata = computedAsync(() => selectProviderMetadata(
  providersStore.getProviderDefinition(providerId),
  t,
  { id: providerId },
))

// Web Speech API settings (no API key needed, but language and options)
const settings = computed({
  get: () => providers.value[providerId] || {},
  set: (value) => {
    providers.value[providerId] = value
  },
})

const language = computed({
  get: () => typeof settings.value.language === 'string' ? settings.value.language : 'en-US',
  set: (value) => {
    if (!providers.value[providerId])
      providers.value[providerId] = {}
    providers.value[providerId].language = value
  },
})

const continuous = computed({
  get: () => typeof settings.value.continuous === 'boolean' ? settings.value.continuous : true,
  set: (value) => {
    if (!providers.value[providerId])
      providers.value[providerId] = {}
    providers.value[providerId].continuous = value
  },
})

const interimResults = computed({
  get: () => typeof settings.value.interimResults === 'boolean' ? settings.value.interimResults : true,
  set: (value) => {
    if (!providers.value[providerId])
      providers.value[providerId] = {}
    providers.value[providerId].interimResults = value
  },
})

// Common languages for the Web Speech API, named in the interface language.
const languageNames = computed(() => new Intl.DisplayNames([locale.value], { type: 'language', languageDisplay: 'standard' }))
const languageOptions = computed(() => ['en-US', 'en-GB', 'es-ES', 'fr-FR', 'de-DE', 'it-IT', 'pt-BR', 'ja-JP', 'ko-KR', 'zh-CN', 'zh-TW', 'ru-RU']
  .map(value => ({ label: languageNames.value.of(value) ?? value, value })))

function ensureProviderSettings() {
  if (!providers.value[providerId]) {
    providers.value[providerId] = {
      language: 'en-US',
      continuous: true,
      interimResults: true,
    }
  }
}

function handleResetSettings() {
  providers.value[providerId] = {
    language: 'en-US',
    continuous: true,
    interimResults: true,
  }
}

// Check if Web Speech API is available
const isWebSpeechAPIAvailable = computed(() => {
  return typeof window !== 'undefined'
    && ('webkitSpeechRecognition' in window || 'SpeechRecognition' in window)
})

const settingsAudioDeviceStore = useSettingsAudioDevice()
const { askPermission } = settingsAudioDeviceStore
const { audioInputOptions, selectedAudioInput } = storeToRefs(settingsAudioDeviceStore)

onMounted(async () => {
  ensureProviderSettings()
  await askPermission()
})

const hearing = useHearingStore()
const testTranscriptionText = ref('')
const { controller, state, snapshot, error: testTranscriptionError } = useVoiceController({
  transcriber: () => hearing.createTranscriber(providerId),
  submit: async (submission) => {
    testTranscriptionText.value = submission.text
    return { status: 'drafted', draftId: submission.submissionId }
  },
})
const isTestingSTT = computed(() => state.value?.phase === 'pending' || state.value?.phase === 'capturing')
const isTranscribing = computed(() => state.value?.phase === 'finalizing')
const testStreamingText = computed(() => isTestingSTT.value || isTranscribing.value ? snapshot.value?.corrected.text ?? '' : '')
const testStatusMessage = computed(() => {
  if (state.value?.phase === 'pending')
    return t('stage.chat.voice-message.starting')
  if (state.value?.phase === 'capturing')
    return t('stage.chat.voice-message.recording')
  if (state.value?.phase === 'finalizing')
    return t('stage.chat.voice-preview.processing')
  return ''
})

/** The settings that the test runs with. */
const testFacts = computed(() => {
  const onOff = (value: boolean) => value ? t('settings.pages.providers.provider.browser-web-speech-api.test.info.on') : t('settings.pages.providers.provider.browser-web-speech-api.test.info.off')
  return [
    { label: t('settings.pages.providers.provider.browser-web-speech-api.test.info.provider'), value: t('settings.pages.providers.provider.browser-web-speech-api.title') },
    { label: t('settings.pages.providers.provider.browser-web-speech-api.test.info.language'), value: languageNames.value.of(language.value) ?? language.value },
    { label: t('settings.pages.providers.provider.browser-web-speech-api.test.info.mode'), value: t('settings.pages.providers.provider.browser-web-speech-api.test.info.streaming') },
    { label: t('settings.pages.providers.provider.browser-web-speech-api.test.info.continuous'), value: onOff(continuous.value) },
    { label: t('settings.pages.providers.provider.browser-web-speech-api.test.info.interim-results'), value: onOff(interimResults.value) },
  ]
})

function startSTTTest() {
  testTranscriptionText.value = ''
  controller.beginInput({ sessionId: 'web-speech-preview', interruptTurns: [], start: { kind: 'after-silence' } })
}

function stopSTTTest() {
  void controller.activeInput?.end()
}
</script>

<template>
  <ProviderSettingsLayout
    :provider-name="providerMetadata?.localizedName || 'Web Speech API'"
    :provider-icon="providerMetadata?.icon"
    :provider-icon-color="providerMetadata?.iconColor"
    :on-back="() => router.back()"
  >
    <div
      :class="[
        'flex flex-col gap-6',
        'md:flex-row',
      ]"
    >
      <ProviderSettingsContainer class="w-full md:w-[40%] space-y-6">
        <Alert
          v-if="!isWebSpeechAPIAvailable"
          tone="danger"
          :title="t('settings.pages.providers.provider.browser-web-speech-api.unavailable.title')"
        >
          {{ t('settings.pages.providers.provider.browser-web-speech-api.unavailable.description') }}
        </Alert>

        <Alert
          v-else
          tone="info"
          :title="t('settings.pages.providers.provider.browser-web-speech-api.intro.title')"
        >
          {{ t('settings.pages.providers.provider.browser-web-speech-api.intro.description') }}
        </Alert>

        <ProviderBasicSettings
          :title="t('settings.pages.providers.common.section.basic.title')"
          :description="t('settings.pages.providers.common.section.basic.description')"
          :on-reset="handleResetSettings"
        >
          <div class="space-y-4">
            <FieldCombobox
              v-model="language"
              :label="t('settings.pages.providers.provider.browser-web-speech-api.fields.field.language.label')"
              :description="t('settings.pages.providers.provider.browser-web-speech-api.fields.field.language.description')"
              :options="languageOptions"
              layout="vertical"
            />

            <FieldCheckbox
              v-model="continuous"
              :label="t('settings.pages.providers.provider.browser-web-speech-api.fields.field.continuous.label')"
              :description="t('settings.pages.providers.provider.browser-web-speech-api.fields.field.continuous.description')"
            />

            <FieldCheckbox
              v-model="interimResults"
              :label="t('settings.pages.providers.provider.browser-web-speech-api.fields.field.interim-results.label')"
              :description="t('settings.pages.providers.provider.browser-web-speech-api.fields.field.interim-results.description')"
            />
          </div>
        </ProviderBasicSettings>
      </ProviderSettingsContainer>

      <!-- Speech-to-Text Test Section -->
      <div
        :class="[
          'w-full',
          'flex flex-col gap-6',
          'md:w-[60%]',
        ]"
      >
        <div
          :class="[
            'w-full',
            'flex flex-col gap-4',
            'rounded-xl',
            'bg-neutral-50',
            'p-4',
            'dark:bg-[rgba(0,0,0,0.3)]',
          ]"
        >
          <h2
            :class="[
              'text-lg text-neutral-500',
              'md:text-2xl',
              'dark:text-neutral-400',
            ]"
          >
            {{ t('settings.pages.providers.provider.browser-web-speech-api.test.title') }}
          </h2>
          <div
            :class="[
              'mb-2',
              'text-sm text-neutral-400',
              'dark:text-neutral-500',
            ]"
          >
            {{ t('settings.pages.providers.provider.browser-web-speech-api.test.description') }}
          </div>

          <Alert v-if="!isWebSpeechAPIAvailable" tone="warning">
            {{ t('settings.pages.providers.provider.browser-web-speech-api.test.unavailable') }}
          </Alert>

          <div v-else class="flex flex-col gap-4">
            <!-- Audio Input Device Selector - Always visible when Web Speech API is available -->
            <div class="flex items-center gap-2">
              <FieldCombobox
                v-model="selectedAudioInput"
                :label="t('settings.pages.providers.provider.browser-web-speech-api.test.input-device.label')"
                :description="t('settings.pages.providers.provider.browser-web-speech-api.test.input-device.description')"
                :options="audioInputOptions"
                :placeholder="t('settings.pages.providers.provider.browser-web-speech-api.test.input-device.placeholder')"
                layout="vertical"
                class="flex-1"
              />
            </div>

            <!-- Warning if no device selected -->
            <Alert v-if="!selectedAudioInput" tone="warning">
              {{ t('settings.pages.providers.provider.browser-web-speech-api.test.select-device') }}
            </Alert>

            <div class="flex items-center gap-2">
              <Button
                :disabled="!selectedAudioInput || (isTranscribing && !isTestingSTT)"
                class="flex-1"
                @click="isTestingSTT ? stopSTTTest() : startSTTTest()"
              >
                <div v-if="isTranscribing" class="mr-2 animate-spin">
                  <div class="i-solar:spinner-line-duotone text-lg" />
                </div>
                <div v-else-if="isTestingSTT" class="mr-2">
                  <div class="i-solar:stop-circle-line-duotone text-lg" />
                </div>
                <div v-else class="mr-2">
                  <div class="i-solar:microphone-line-duotone text-lg" />
                </div>
                {{ isTestingSTT ? t('settings.pages.providers.provider.browser-web-speech-api.test.stop') : isTranscribing ? t('settings.pages.providers.provider.browser-web-speech-api.test.transcribing') : t('settings.pages.providers.provider.browser-web-speech-api.test.start') }}
              </Button>
            </div>

            <Alert v-if="testTranscriptionError" tone="danger" :title="t('settings.pages.providers.provider.browser-web-speech-api.test.error-title')" live="polite">
              <pre :class="['whitespace-pre-wrap break-all']">{{ String(testTranscriptionError) }}</pre>
            </Alert>

            <Alert v-if="testStatusMessage" tone="info" :loading="isTranscribing" live="polite">
              {{ testStatusMessage }}
            </Alert>

            <Alert tone="info">
              {{ t('settings.pages.providers.provider.browser-web-speech-api.test.streaming-mode') }}
            </Alert>

            <div class="space-y-3">
              <div>
                <label
                  :class="[
                    'mb-1',
                    'block',
                    'text-sm text-neutral-700 font-medium',
                    'dark:text-neutral-300',
                  ]"
                >
                  {{ t('settings.pages.providers.provider.browser-web-speech-api.test.result') }}
                </label>
                <div
                  v-if="testTranscriptionText || testStreamingText"
                  :class="[
                    'min-h-[100px]',
                    'border border-neutral-200 rounded-lg',
                    'bg-white',
                    'p-3',
                    'text-sm',
                    'dark:border-neutral-700 dark:bg-neutral-900',
                  ]"
                >
                  <div v-if="testStreamingText" class="text-neutral-600 dark:text-neutral-400">
                    <div class="mb-2 font-medium">
                      {{ t('settings.pages.providers.provider.browser-web-speech-api.test.live-text') }}
                    </div>
                    <div class="whitespace-pre-wrap">
                      {{ testStreamingText }}
                    </div>
                  </div>
                  <div v-if="testTranscriptionText" class="text-neutral-700 dark:text-neutral-200">
                    <div
                      v-if="testStreamingText" :class="[
                        'mb-2 mt-3 pt-2',
                        'border-t border-neutral-200',
                        'font-medium',
                        'dark:border-neutral-700',
                      ]"
                    >
                      {{ t('settings.pages.providers.provider.browser-web-speech-api.test.final-text') }}
                    </div>
                    <div class="whitespace-pre-wrap">
                      {{ testTranscriptionText }}
                    </div>
                  </div>
                </div>
                <div
                  v-else
                  :class="[
                    'min-h-[100px]',
                    'rounded-lg',
                    'bg-neutral-100',
                    'p-3',
                    'text-sm text-neutral-400',
                    'dark:bg-neutral-900/50',
                    'dark:text-neutral-500',
                  ]"
                >
                  {{ t('settings.pages.providers.provider.browser-web-speech-api.test.empty') }}
                </div>
              </div>

              <div class="text-xs text-neutral-500 dark:text-neutral-400">
                <div v-for="fact in testFacts" :key="fact.label">
                  {{ fact.label }}: <span class="font-medium">{{ fact.value }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  </ProviderSettingsLayout>
</template>

<route lang="yaml">
meta:
  layout: settings
  stageTransition:
    name: slide
</route>
