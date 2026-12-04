<script setup lang="ts">
import { ConnectionSettings } from '@proj-airi/stage-ui/components'

import ServerChannelQrScanner from './components/server-channel-qr-scanner.vue'
</script>

<template>
  <ConnectionSettings>
    <template #platform-specific>
      <ServerChannelQrScanner />
    </template>
  </ConnectionSettings>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.connection.title
  subtitleKey: settings.title
  descriptionKey: settings.pages.connection.description
  icon: i-solar:wi-fi-router-bold-duotone
  settingsEntry: true
  order: 8
  stageTransition:
    name: slide
</route>
