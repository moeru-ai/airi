<script setup lang="ts">
import { Composio } from '@proj-airi/stage-ui/components'
</script>

<template>
  <Composio />
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.composio.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
    pageSpecificAvailable: true
</route>
