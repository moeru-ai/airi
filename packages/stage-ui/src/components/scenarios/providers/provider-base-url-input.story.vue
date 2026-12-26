<script setup lang="ts">
import { ref } from 'vue'

import ProviderBaseUrlInput from './provider-base-url-input.vue'

const emptyUrl = ref('')
const defaultUrl = ref('https://api.openai.com/v1/')
const customUrl = ref('https://custom-api.example.com/v1/')
</script>

<template>
  <Story
    title="Base URL Input"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="empty"
      title="Empty"
    >
      <ProviderBaseUrlInput
        v-model="emptyUrl"
        placeholder="https://api.example.com/v1/"
      />
    </Variant>

    <Variant
      id="default-url"
      title="Default URL"
    >
      <ProviderBaseUrlInput
        v-model="defaultUrl"
        placeholder="https://api.openai.com/v1/"
      />
    </Variant>

    <Variant
      id="custom-url"
      title="Custom URL"
    >
      <ProviderBaseUrlInput
        v-model="customUrl"
        placeholder="https://api.example.com/v1/"
      />
    </Variant>

    <Variant
      id="required"
      title="Required"
    >
      <ProviderBaseUrlInput
        v-model="emptyUrl"
        placeholder="https://api.example.com/v1/"
        required
      />
    </Variant>

    <Variant
      id="custom-label"
      title="Custom Label"
    >
      <ProviderBaseUrlInput
        v-model="emptyUrl"
        label="API Endpoint"
        description="The base URL for the API service"
        placeholder="https://api.example.com/v1/"
      />
    </Variant>
  </Story>
</template>
