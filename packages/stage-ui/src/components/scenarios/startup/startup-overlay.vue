<script setup lang="ts">
import StartupScreen from '@proj-airi/ui-loading-screens/startup-screen'

import { storeToRefs } from 'pinia'
import { computed, nextTick, onMounted, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useStartupResourcesStore } from '../../../stores/startup-resources'

defineProps<{ logoSrc: string }>()

const emit = defineEmits<{
  (e: 'finished'): void
  (e: 'skipModel'): void
}>()
const { t } = useI18n()

const resourceLabels = new Map([
  ['auth', () => t('stage.startup.resources.auth')],
  ['modelIndex', () => t('stage.startup.resources.modelIndex')],
  ['card', () => t('stage.startup.resources.card')],
  ['chat', () => t('stage.startup.resources.chat')],
  ['services', () => t('stage.startup.resources.services')],
  ['modelData', () => t('stage.startup.resources.modelData')],
  ['modelSelection', () => t('stage.startup.resources.modelSelection')],
  ['audio', () => t('stage.startup.resources.audio')],
  ['route', () => t('stage.startup.resources.route')],
  ['model', () => t('stage.startup.resources.model')],
])
const startup = useStartupResourcesStore()
const { progress, failed, ready } = storeToRefs(startup)
const errorTitle = computed(() => failed.value
  ? t('stage.startup.failed-resource', { resource: resourceLabels.get(failed.value.id)?.() ?? failed.value.id })
  : t('stage.startup.failed'))
const phase = ref<'splash' | 'loading' | 'done'>('splash')
const opened = ref(false)
let opening: Promise<void>

function retry() {
  window.location.reload()
}

onMounted(() => {
  opening = new Promise(resolve => setTimeout(resolve, 500))
  phase.value = 'loading'
  opened.value = true
})

watch([ready, opened], async ([isReady, isOpen]) => {
  if (!isReady || !isOpen || phase.value === 'done')
    return
  await opening
  await nextTick()
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  phase.value = 'done'
  emit('finished')
  // Mark presentation finished after emitting `finished` so hosts can open onboarding in the
  // same synchronous turn before watchers see the startup overlay clear.
  startup.finish()
})
</script>

<template>
  <div class="startup-covered-content" :inert="phase !== 'done'" :aria-hidden="phase !== 'done' ? 'true' : undefined">
    <slot />
  </div>
  <StartupScreen
    :phase="failed ? 'error' : phase"
    :progress="progress"
    :logo-src="logoSrc"
    :label="t('stage.operations.load-models-status.loading')"
    :error-title="errorTitle"
    :error-hint="failed?.id === 'model' ? t('stage.startup.recover-model') : t('stage.startup.recover')"
    :error-message="failed?.error"
    :error-details-label="t('stage.startup.details')"
    :error-details-close-label="t('stage.startup.close-details')"
    :retry-label="t('stage.startup.retry')"
    :alternative-label="failed?.id === 'model' ? t('stage.startup.continue-without-model') : undefined"
    @retry="retry"
    @alternative="emit('skipModel')"
  />
</template>

<style scoped>
.startup-covered-content {
  display: contents;
}
</style>
