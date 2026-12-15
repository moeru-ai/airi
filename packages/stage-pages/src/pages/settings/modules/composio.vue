<script setup lang="ts">
import { Composio } from '@proj-airi/stage-ui/components'
import { COMPOSIO_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { Alert } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const featureFlags = useFeatureFlagsStore()
// A user can open this route by its address, so the page checks the rollout flag itself.
const enabled = computed(() => featureFlags.isEnabled(COMPOSIO_FLAG.key))
</script>

<template>
  <Alert v-if="!enabled" tone="info">
    {{ t('settings.pages.modules.composio.unavailable') }}
  </Alert>
  <Composio v-else />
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
