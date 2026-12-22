<script setup lang="ts">
import { reactive } from 'vue'

import MemoryRuntimeSettings from './memory-runtime-settings.vue'

const states = reactive([
  { id: 'empty', status: 'idle' as const, enabled: true, url: '', token: '' },
  { id: 'loading', status: 'connecting' as const, enabled: true, url: 'wss://example.com/memory', token: 'example-service-token' },
  { id: 'ready', status: 'ready' as const, enabled: true, url: 'wss://example.com/memory', token: 'example-service-token' },
  { id: 'error', status: 'error' as const, enabled: true, url: 'wss://example.com/memory', token: 'example-service-token' },
])
</script>

<template>
  <Story title="Memory / Subnext runtime" :layout="{ type: 'single', iframe: true }">
    <Variant v-for="state in states" :id="state.id" :key="state.id" :title="state.id">
      <MemoryRuntimeSettings v-model:enabled="state.enabled" v-model:url="state.url" v-model:token="state.token" :status="state.status" />
    </Variant>
  </Story>
</template>
