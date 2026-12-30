<script setup lang="ts">
import type { ScreenFocus } from '../composables/screen-awareness'

import { Alert, Button, FieldRange, FieldSelect, SettingsCard } from '@proj-airi/ui'
import { computed, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useScreenAwareness } from '../composables/use-screen-awareness'

defineProps<{ panel: HTMLElement | null }>()
const active = defineModel<boolean>('active', { required: true })
const { t } = useI18n()
const {
  sources,
  sourceId,
  focus,
  intervalMs,
  enabled,
  canStart,
  error,
  needsPermission,
  hasFetched,
  refreshing,
  active: sharing,
  continuous,
  reading,
  description,
  requestPermission,
  refresh,
  start,
  stop,
} = useScreenAwareness()

const modes = computed<{ value: ScreenFocus, label: string }[]>(() => [
  { value: 'general', label: t('settings.pages.modules.vision.screen.general') },
  { value: 'minecraft', label: t('settings.pages.modules.vision.screen.minecraft') },
  { value: 'factorio', label: t('settings.pages.modules.vision.screen.factorio') },
])
const status = computed(() => {
  if (reading.value)
    return t('settings.pages.modules.vision.screen.reading')
  return continuous.value ? t('settings.pages.modules.vision.screen.live') : t('settings.pages.modules.vision.screen.ready')
})
const stopLabel = computed(() => {
  if (continuous.value)
    return t('settings.pages.modules.vision.screen.stop')
  return reading.value ? t('settings.pages.modules.vision.screen.cancel') : t('settings.pages.modules.vision.screen.clear')
})

watch(sharing, (next) => {
  active.value = next
}, { flush: 'sync' })
</script>

<template>
  <Teleport :to="panel ?? 'body'">
    <SettingsCard v-if="panel">
      <div :class="['flex flex-col gap-4', 'min-w-0']">
        <div :class="['flex flex-wrap items-center gap-2']">
          <span :class="['i-solar:monitor-line-duotone text-xl', 'text-primary-600 dark:text-primary-300']" aria-hidden="true" />
          <h2 :class="['text-lg font-medium', 'text-neutral-800 dark:text-neutral-100']">
            {{ t('settings.pages.modules.vision.screen.title') }}
          </h2>
          <span :class="['ml-auto px-2 py-1 rounded-lg text-xs', 'bg-primary-100/65 text-primary-800 dark:bg-primary-900/40 dark:text-primary-200']">
            AIRI · Auto
          </span>
        </div>
        <p :class="['m-0 text-sm leading-6', 'text-neutral-600 dark:text-neutral-300']">
          {{ t('settings.pages.modules.vision.screen.privacy') }}
        </p>
        <Alert v-if="!enabled" tone="info" :title="t('settings.pages.modules.vision.screen.unavailable')" />
        <template v-else>
          <div :class="['flex flex-wrap items-end gap-2']">
            <FieldSelect
              v-if="hasFetched"
              v-model="sourceId"
              :class="['min-w-0 flex-1 basis-52']"
              layout="vertical"
              :disabled="sharing || refreshing || !sources.length"
              :options="sources"
              :label="t('settings.pages.modules.vision.screen.source')"
              :placeholder="t('settings.pages.modules.vision.screen.placeholder')"
            >
              <template #value="{ option, placeholder }">
                <span :class="['block truncate', !option && 'text-neutral-500 dark:text-neutral-400']">
                  {{ option?.label ?? placeholder }}
                </span>
              </template>
            </FieldSelect>
            <Button
              v-if="!sharing"
              :icon="hasFetched ? 'i-solar:refresh-line-duotone' : 'i-solar:window-frame-line-duotone'"
              :loading="refreshing"
              :disabled="refreshing"
              :label="hasFetched ? t('settings.pages.modules.vision.screen.refresh') : t('settings.pages.modules.vision.screen.choose')"
              @click="refresh()"
            />
          </div>
          <p v-if="hasFetched && !sources.length && !error" :class="['m-0 text-sm text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.modules.vision.screen.empty') }}
          </p>
          <FieldSelect
            v-model="focus"
            :disabled="sharing"
            :options="modes"
            :label="t('settings.pages.modules.vision.screen.focus')"
            :description="focus === 'general' ? undefined : t('settings.pages.modules.vision.screen.game-note')"
          />
          <FieldRange
            v-if="!sharing"
            v-model="intervalMs"
            :label="t('settings.pages.modules.vision.capture.interval.label')"
            :description="t('settings.pages.modules.vision.screen.cadence')"
            :min="3000"
            :max="30000"
            :step="1000"
            :format-value="value => t('settings.pages.modules.vision.screen.seconds', { count: value / 1000 })"
          />
          <Alert v-if="error" tone="warning" :title="error" />
          <Button
            v-if="needsPermission"
            :label="t('settings.pages.modules.vision.screen.permissions')"
            @click="requestPermission()"
          />
          <div v-if="!sharing" :class="['flex flex-wrap gap-2']">
            <Button
              color="primary" variant="primary" icon="i-solar:camera-line-duotone"
              :label="t('settings.pages.modules.vision.screen.once')"
              :disabled="!canStart"
              @click="start(false)"
            />
            <Button
              color="primary" icon="i-solar:play-circle-line-duotone"
              :label="t('settings.pages.modules.vision.screen.start')"
              :disabled="!canStart"
              @click="start(true)"
            />
          </div>
          <div v-else :class="['flex flex-col gap-3 rounded-xl p-3', 'bg-primary-50 dark:bg-primary-950/30']">
            <div :class="['flex flex-wrap items-center justify-between gap-2']">
              <span role="status" :class="['inline-flex items-center gap-2 font-medium']">
                <span :class="['size-2 rounded-full', continuous ? 'bg-green-500' : 'bg-primary-500']" />
                {{ status }}
              </span>
              <Button color="neutral" icon="i-solar:stop-circle-line-duotone" :label="stopLabel" @click="stop()" />
            </div>
            <p v-if="description" :class="['m-0 max-h-42 overflow-y-auto whitespace-pre-wrap break-words text-sm leading-6']">
              {{ description }}
            </p>
            <p v-if="continuous || description" :class="['m-0 text-sm', 'text-neutral-600 dark:text-neutral-300']">
              {{ continuous ? t('settings.pages.modules.vision.screen.ongoing') : t('settings.pages.modules.vision.screen.expiry') }}
            </p>
          </div>
        </template>
      </div>
    </SettingsCard>
    <div
      v-else-if="sharing"
      :class="[
        'fixed bottom-5 left-1/2 z-100 -translate-x-1/2',
        'flex max-w-[95vw] items-center gap-3 rounded-full py-1 pl-4 pr-1 shadow-md',
        'bg-white text-sm text-neutral-800 dark:bg-neutral-800 dark:text-neutral-100',
      ]"
    >
      <span role="status">{{ status }}</span>
      <Button shape="rounded" icon="i-solar:stop-circle-line-duotone" :label="stopLabel" @click="stop()" />
    </div>
  </Teleport>
</template>
