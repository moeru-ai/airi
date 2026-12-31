<script setup lang="ts">
import type { VoiceInfo } from '../../../stores/providers/provider'

import { ref } from 'vue'

import SpeechPlayground from './speech-playground.vue'

const voices: VoiceInfo[] = [
  { id: 'lady', name: 'Graceful Lady', provider: 'example', languages: [{ code: 'en', title: 'English' }] },
  { id: 'scholar', name: 'Wise Scholar', provider: 'example', languages: [{ code: 'es', title: 'Spanish' }] },
]

const savedVoice = ref('scholar')
const missingVoice = ref('deleted-voice')
const emptyVoice = ref('')

async function generateSpeech() {
  return new ArrayBuffer(0)
}
</script>

<template>
  <Story
    title="Speech Playground"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="saved-voice"
      title="Saved voice"
    >
      <SpeechPlayground
        v-model:voice="savedVoice"
        :available-voices="voices"
        :generate-speech="generateSpeech"
        api-key-configured
      />
    </Variant>

    <Variant
      id="saved-voice-gone"
      title="Saved voice no longer listed"
    >
      <SpeechPlayground
        v-model:voice="missingVoice"
        :available-voices="voices"
        :generate-speech="generateSpeech"
        api-key-configured
      />
      <div>Saved voice: {{ missingVoice }}</div>
    </Variant>

    <Variant
      id="no-saved-voice"
      title="No saved voice"
    >
      <SpeechPlayground
        v-model:voice="emptyVoice"
        :available-voices="voices"
        :generate-speech="generateSpeech"
        api-key-configured
      />
      <div>Saved voice: {{ emptyVoice || 'none' }}</div>
    </Variant>
  </Story>
</template>
