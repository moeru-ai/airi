<script setup lang="ts">
import { ref } from 'vue'

import ProviderApiKeyInput from './provider-api-key-input.vue'

const apiKey = ref('')
const filledApiKey = ref('sk-...')
</script>

<template>
  <Story
    title="API Key Input"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="empty"
      title="Empty"
    >
      <ProviderApiKeyInput
        v-model="apiKey"
        provider-name="OpenAI"
        placeholder="sk-..."
      />
    </Variant>

    <Variant
      id="filled"
      title="Filled"
    >
      <ProviderApiKeyInput
        v-model="filledApiKey"
        provider-name="OpenAI"
        placeholder="sk-..."
      />
    </Variant>

    <Variant
      id="custom-label"
      title="Custom Label"
    >
      <ProviderApiKeyInput
        v-model="apiKey"
        provider-name="OpenAI"
        label="Secret API Key"
        description="Enter your secret API key from the provider dashboard"
        placeholder="sk-..."
      />
    </Variant>

    <Variant
      id="not-required"
      title="Not Required"
    >
      <ProviderApiKeyInput
        v-model="apiKey"
        provider-name="OpenAI"
        :required="false"
        placeholder="sk-..."
      />
    </Variant>
  </Story>
</template>
