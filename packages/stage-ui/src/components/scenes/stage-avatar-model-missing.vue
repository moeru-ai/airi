<script setup lang="ts">
import { OverlayButton, Progress } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

defineProps<{
  /**
   * Why the Stage is empty.
   *
   * - `missing`: the active card has no model.
   * - `unavailable`: this device cannot load the model of the active card.
   * - `downloading`: the model of the active card comes from the account, and its file downloads now.
   */
  reason: 'missing' | 'unavailable' | 'downloading'
  /** Name of the active card, shown in the message. */
  name: string
  /** The percent of the download. Absent before the first bytes arrive. */
  progress?: number
}>()

defineEmits<{
  select: []
}>()

const { t } = useI18n()
</script>

<template>
  <div
    :class="[
      'pointer-events-none absolute inset-0 z-20 p-6',
      'flex items-center justify-center',
    ]"
  >
    <div
      data-testid="stage-avatar-model-missing"
      :class="[
        'pointer-events-auto max-w-xs',
        'flex flex-col items-center gap-3 px-5 py-4',
        'rounded-2xl text-center backdrop-blur-md',
        'bg-neutral-50/80 text-neutral-900 dark:bg-neutral-900/70 dark:text-neutral-50',
      ]"
    >
      <template v-if="reason === 'downloading'">
        <div :class="['text-sm font-medium']">
          {{ t('stage.avatar-model-missing.downloading-title', { name }) }}
        </div>
        <div :class="['flex w-40 flex-col items-center gap-1']">
          <Progress
            :progress="progress ?? 0"
            role="progressbar"
            aria-valuemin="0"
            aria-valuemax="100"
            :aria-valuenow="progress ?? 0"
            :aria-label="t('stage.avatar-model-missing.downloading-title', { name })"
            :class="['w-full']"
          />
          <span v-if="progress !== undefined" :class="['text-xs tabular-nums opacity-70']">
            {{ t('stage.avatar-model-missing.downloading-progress', { percent: progress }) }}
          </span>
        </div>
      </template>
      <div v-else :class="['text-sm font-medium']">
        {{ reason === 'missing' ? t('stage.avatar-model-missing.title') : t('stage.avatar-model-missing.unavailable-title') }}
      </div>
      <div v-if="reason !== 'downloading'" :class="['text-xs opacity-70']">
        {{ t('stage.avatar-model-missing.description', { name }) }}
      </div>
      <div v-if="reason !== 'downloading'" :class="['flex']">
        <OverlayButton
          icon="i-solar:user-rounded-linear"
          :label="t('stage.avatar-model-missing.select')"
          @click="$emit('select')"
        />
      </div>
    </div>
  </div>
</template>
