<script setup lang="ts">
import type { OnboardingStep } from './types'

import { ResponsiveDialog } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

import Onboarding from './onboarding.vue'

const props = withDefaults(defineProps<{
  extraSteps?: OnboardingStep[]
  scaleBackground?: boolean
  instantOpen?: boolean
}>(), {
  scaleBackground: true,
})

const emit = defineEmits<{
  (e: 'configured'): void
}>()

const { t } = useI18n()

const showDialog = defineModel({ type: Boolean, default: false, required: false })
</script>

<template>
  <ResponsiveDialog
    v-model="showDialog"
    :title="t('settings.dialogs.onboarding.dialog-title')"
    size="2xl"
    :instant-open="props.instantOpen"
    :drawer-scale-background="props.scaleBackground"
    content-class="h-[min(100dvh,48rem)]"
  >
    <div :class="['min-h-0 min-w-0 w-full flex flex-1 flex-col']">
      <Onboarding :extra-steps="props.extraSteps" @configured="emit('configured')" />
    </div>
  </ResponsiveDialog>
</template>
