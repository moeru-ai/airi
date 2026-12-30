<script setup lang="ts">
import type { VoiceInfo } from '../../../stores/providers/provider'

import { errorMessageFrom } from '@moeru/std'
import { FieldCheckbox, FieldCombobox } from '@proj-airi/ui'
import { computed, onUnmounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { TestDummyMarker } from '../../gadgets'

const props = defineProps<{
  // Input fields
  defaultText?: string
  availableVoices: VoiceInfo[]
  /**
   * Selection owned by the caller, so the page can persist it. Omit the prop to
   * keep the choice local to this preview.
   */
  voice?: string

  // Provider-specific handlers (provided from parent)
  generateSpeech: (input: string, voice: string, useSSML: boolean) => Promise<ArrayBuffer>

  // Current state
  apiKeyConfigured?: boolean
  voicesLoading?: boolean
}>()

const emit = defineEmits<{
  'update:voice': [voice: string]
}>()

const { t } = useI18n()

// Playground state
const testText = ref(props.defaultText || t('settings.pages.modules.speech.sections.section.playground.default-text'))
const isGenerating = ref(false)
const audioUrl = ref('')
const errorMessage = ref('')
const audioPlayer = ref<HTMLAudioElement | null>(null)
const useSSML = ref(false)
const ssmlText = ref('')
const selectedVoice = ref(props.voice ?? '')

// The catalog decides which entries exist. A selection the catalog no longer
// offers falls back to the first entry, so a deleted voice cannot leave the
// preview on an ID the API rejects. A listed selection is kept, which is what
// makes a saved voice survive a reopen.
watch(
  () => props.availableVoices,
  (newVoices) => {
    if (newVoices.length === 0)
      return
    const current = selectedVoice.value
    if (current && newVoices.some(voice => voice.id === current))
      return
    selectedVoice.value = newVoices[0]?.id || ''
  },
  { immediate: true },
)

// A bound selection is the caller's state. The caller's value restores the
// preview, and only a user pick goes back. The catalog fallback above stays
// local: a follower window can receive the catalog before the saved voice, and
// the page would then save the first entry over the saved voice.
watch(() => props.voice, (value) => {
  if (value !== undefined && value !== selectedVoice.value)
    selectedVoice.value = value
})

// The combobox does not report a pick that equals its own value. A bound
// fallback is therefore shown as the placeholder and not as the selection, so
// the user can pick that same entry and save it.
const voiceIsFallback = computed(() => props.voice !== undefined && selectedVoice.value !== props.voice)

function pickVoice(value = '') {
  selectedVoice.value = value
  if (props.voice !== undefined)
    emit('update:voice', value)
}

// A catalog can hold the same display name for many languages, so the option
// label carries the locale code. The option slot renders the name and the code
// separately, as a badge.
const voiceNameById = computed(() => new Map(props.availableVoices.map(voice => [voice.id, voice.name])))

const voiceLocaleById = computed(() => new Map(props.availableVoices.map((voice) => {
  const codes = voice.languages.map(language => language.code.toUpperCase()).filter(code => code !== 'UND')
  return [voice.id, codes.join(' ')]
})))

const voiceOptions = computed(() => {
  return props.availableVoices.map((voice) => {
    const locale = voiceLocaleById.value.get(voice.id) ?? ''

    return {
      value: voice.id,
      label: locale ? `${voice.name} · ${locale}` : voice.name,
    }
  })
})

const selectedVoiceLabel = computed(() => voiceOptions.value.find(option => option.value === selectedVoice.value)?.label)

// Function to generate speech
async function handleGenerateTestSpeech() {
  if ((!testText.value.trim() && !useSSML.value) || (useSSML.value && !ssmlText.value.trim()) || !selectedVoice.value)
    return

  isGenerating.value = true
  errorMessage.value = ''

  try {
    // Stop any currently playing audio
    if (audioUrl.value) {
      stopTestAudio()
    }

    const input = useSSML.value ? ssmlText.value : testText.value

    const response = await props.generateSpeech(input, selectedVoice.value, useSSML.value)

    // Convert the response to a blob and create an object URL
    audioUrl.value = URL.createObjectURL(new Blob([response]))

    // Play the audio
    setTimeout(() => {
      if (audioPlayer.value) {
        audioPlayer.value.play()
      }
    }, 100)
  }
  catch (error) {
    console.error('Error generating speech:', error)
    errorMessage.value = errorMessageFrom(error) ?? 'An unknown error occurred'
  }
  finally {
    isGenerating.value = false
  }
}

// Function to stop audio playback
function stopTestAudio() {
  if (audioPlayer.value) {
    audioPlayer.value.pause()
    audioPlayer.value.currentTime = 0
  }

  // Clean up the object URL to prevent memory leaks
  if (audioUrl.value) {
    URL.revokeObjectURL(audioUrl.value)
    audioUrl.value = ''
  }
}

// Clean up when component is unmounted
onUnmounted(() => {
  if (audioUrl.value) {
    URL.revokeObjectURL(audioUrl.value)
  }
})

// Expose public methods and state
defineExpose({
  testText,
  ssmlText,
  useSSML,
  selectedVoice,
  isGenerating,
  audioUrl,
  errorMessage,
  audioPlayer,
  generateTestSpeech: handleGenerateTestSpeech,
  stopTestAudio,
})
</script>

<template>
  <div class="w-full rounded-xl">
    <h2
      :class="[
        'mb-4',
        'w-full',
        'text-lg text-neutral-500',
        'md:text-2xl',
        'dark:text-neutral-400',
      ]"
    >
      <div class="inline-flex items-center gap-4">
        <TestDummyMarker />
        <div>
          {{ t('settings.pages.providers.provider.elevenlabs.playground.title') }}
        </div>
      </div>
    </h2>
    <div class="flex flex-col gap-4">
      <FieldCheckbox
        v-model="useSSML"
        :label="t('settings.pages.modules.speech.sections.section.voice-settings.use-ssml.label')"
        :description="t('settings.pages.modules.speech.sections.section.voice-settings.use-ssml.description')"
      />

      <template v-if="!useSSML">
        <textarea
          v-model="testText"
          :placeholder="t('settings.pages.providers.provider.elevenlabs.playground.fields.field.input.placeholder')"
          :class="[
            'h-24 w-full',
            'border-2 border-neutral-100 rounded-lg border-solid outline-none',
            'bg-neutral-100',
            'px-3 py-2',
            'text-sm',
            'transition-all duration-250 ease-in-out',
            'dark:border-neutral-800 dark:bg-neutral-800',
            'focus:border-neutral-200 focus:bg-neutral-50',
            'dark:focus:border-neutral-700 dark:focus:bg-neutral-900',
          ]"
        />
      </template>
      <template v-else>
        <textarea
          v-model="ssmlText"
          :placeholder="t('settings.pages.modules.speech.sections.section.voice-settings.input-ssml.placeholder')"
          :class="[
            'h-48 w-full',
            'border-2 border-neutral-100 rounded-lg border-solid outline-none',
            'bg-neutral-100',
            'px-3 py-2',
            'text-sm font-mono',
            'transition-all duration-250 ease-in-out',
            'dark:border-neutral-800 dark:bg-neutral-800',
            'focus:border-neutral-200 focus:bg-neutral-50',
            'dark:focus:border-neutral-700 dark:focus:bg-neutral-900',
          ]"
        />
      </template>

      <FieldCombobox
        :model-value="voiceIsFallback ? '' : selectedVoice"
        :options="voiceOptions"
        :placeholder="voiceIsFallback ? selectedVoiceLabel : undefined"
        :label="t('settings.pages.providers.provider.elevenlabs.playground.fields.field.voice.label')"
        :description="t('settings.pages.providers.provider.elevenlabs.playground.fields.field.voice.description')"
        layout="horizontal"
        @update:model-value="pickVoice"
      >
        <template #option="{ option }">
          <span class="truncate">{{ voiceNameById.get(String(option.value)) ?? option.label }}</span>
          <span
            v-if="voiceLocaleById.get(String(option.value))"
            :class="[
              'shrink-0',
              'rounded',
              'bg-neutral-200',
              'px-1.5 py-0.5',
              'text-[10px] text-neutral-700 font-semibold tracking-wide',
              'dark:bg-neutral-700 dark:text-neutral-200',
            ]"
          >{{ voiceLocaleById.get(String(option.value)) }}</span>
        </template>
      </FieldCombobox>

      <!-- Playground actions -->
      <button
        :disabled="isGenerating || voicesLoading || (!testText.trim() && !useSSML) || (useSSML && !ssmlText.trim()) || !selectedVoice || !apiKeyConfigured"
        :class="[
          'rounded-lg px-3 py-1.5 text-sm transition-colors duration-250 ease-in-out',
          'bg-neutral-700 text-neutral-100 dark:bg-neutral-300 dark:text-neutral-900',
          { 'opacity-50 cursor-not-allowed': isGenerating || voicesLoading || (!testText.trim() && !useSSML) || (useSSML && !ssmlText.trim()) || !selectedVoice || !apiKeyConfigured },
        ]"
        @click="handleGenerateTestSpeech"
      >
        <div :class="['flex flex-row items-center gap-2']">
          <div :class="['i-solar:play-circle-bold-duotone']" />
          <span>{{ isGenerating ? t('settings.pages.providers.provider.elevenlabs.playground.buttons.button.test-voice.generating') : t('settings.pages.providers.provider.elevenlabs.playground.buttons.button.test-voice.label') }}</span>
        </div>
      </button>
      <!-- Error messages -->
      <div v-if="!apiKeyConfigured" class="mt-2 text-sm text-red-500">
        {{ t('settings.pages.providers.provider.elevenlabs.playground.validation.error-missing-api-key') }}
      </div>
      <div v-if="voicesLoading || !selectedVoice" class="mt-2 text-sm text-red-500">
        {{ voicesLoading ? t('settings.pages.modules.speech.sections.section.playground.select-voice.loading') : t('settings.pages.modules.speech.sections.section.playground.select-voice.required') }}
      </div>
      <div v-if="errorMessage" class="mt-2 text-sm text-red-500">
        {{ errorMessage }}
      </div>
      <audio v-if="audioUrl" ref="audioPlayer" :src="audioUrl" controls class="mt-2 w-full" />
    </div>
    <!-- Slot for additional provider-specific UI in the playground -->
    <slot />
  </div>
</template>
