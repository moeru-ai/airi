<script setup lang="ts">
import { ref } from 'vue'

import ProviderAccountIdInput from './provider-account-id-input.vue'

const emptyAccountId = ref('')
const filledAccountId = ref('1234567890abcdef1234567890abcdef')
</script>

<template>
  <Story
    title="Account ID Input"
    group="providers"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="empty"
      title="Empty"
    >
      <ProviderAccountIdInput
        v-model="emptyAccountId"
        placeholder="Your Cloudflare Account ID"
      />
    </Variant>

    <Variant
      id="filled"
      title="Filled"
    >
      <ProviderAccountIdInput
        v-model="filledAccountId"
        placeholder="Your Cloudflare Account ID"
      />
    </Variant>

    <Variant
      id="custom-label"
      title="Custom Label"
    >
      <ProviderAccountIdInput
        v-model="emptyAccountId"
        label="Cloudflare Account ID"
        description="The ID of your Cloudflare account"
        placeholder="Your Cloudflare Account ID"
      />
    </Variant>

    <Variant
      id="not-required"
      title="Not Required"
    >
      <ProviderAccountIdInput
        v-model="emptyAccountId"
        :required="false"
        placeholder="Your Cloudflare Account ID"
      />
    </Variant>
  </Story>
</template>
