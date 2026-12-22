<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { Button, GhostButton, Progress } from '@proj-airi/ui'
import { computed, onMounted, shallowRef } from 'vue'
import { useI18n } from 'vue-i18n'

import { useModelAssetFailureMessage, useModelAssetStatus } from '../../../../composables/use-model-asset-status'
import { formatBytes } from '../../../inference/format-bytes'
import { cancelSherpawModelAssets, ensureSherpawModelAssets, listSherpawModelAssets, removeSherpawModelAssets } from './model-assets'

const props = defineProps<{ modelId: string }>()
const { t } = useI18n()
const { models } = useModelAssetStatus()
const failureMessage = useModelAssetFailureMessage()
const status = computed(() => models.value.find(model => model.id === props.modelId))
const statusLabel = computed(() => {
  switch (status.value?.state) {
    case 'missing':
      return t('settings.pages.providers.provider.sherpaw-transcription.asset.missing')
    case 'downloading':
      return t('settings.pages.providers.provider.sherpaw-transcription.asset.downloading')
    case 'installed':
      return t('settings.pages.providers.provider.sherpaw-transcription.asset.installed')
    case 'bundled':
      return t('settings.pages.providers.provider.sherpaw-transcription.asset.bundled')
    case 'error':
      return t('settings.pages.providers.provider.sherpaw-transcription.asset.error')
    default:
      return t('settings.pages.providers.provider.sherpaw-transcription.asset.unknown')
  }
})
const downloadPercent = computed(() => {
  const progress = status.value?.progress
  return progress?.total
    ? Math.min(100, Math.round(progress.loaded / progress.total * 100))
    : undefined
})
const busy = shallowRef(false)
const cancelling = shallowRef(false)
const cancelled = shallowRef(false)
const error = shallowRef<string>()

async function refresh() {
  try {
    await listSherpawModelAssets()
  }
  catch (cause) {
    error.value = errorMessageFrom(cause) ?? t('settings.pages.providers.provider.sherpaw-transcription.asset.error')
  }
}

async function download() {
  busy.value = true
  cancelled.value = false
  error.value = undefined
  try {
    await ensureSherpawModelAssets(props.modelId)
  }
  catch (cause) {
    if (!cancelled.value)
      error.value = errorMessageFrom(cause) ?? t('settings.pages.providers.provider.sherpaw-transcription.asset.error')
  }
  finally {
    busy.value = false
  }
}

async function cancelDownload() {
  cancelling.value = true
  cancelled.value = true
  error.value = undefined
  try {
    await cancelSherpawModelAssets(props.modelId)
  }
  catch (cause) {
    cancelled.value = false
    error.value = errorMessageFrom(cause) ?? t('settings.pages.providers.provider.sherpaw-transcription.asset.error')
  }
  finally {
    cancelling.value = false
  }
}

async function remove() {
  busy.value = true
  error.value = undefined
  try {
    await removeSherpawModelAssets(props.modelId)
  }
  catch (cause) {
    error.value = errorMessageFrom(cause) ?? t('settings.pages.providers.provider.sherpaw-transcription.asset.error')
  }
  finally {
    busy.value = false
  }
}

onMounted(refresh)
</script>

<template>
  <div :class="['flex items-center justify-between gap-3', 'text-sm']">
    <div :class="['flex flex-col gap-1']">
      <span :class="['font-medium']">{{ t('settings.pages.providers.provider.sherpaw-transcription.asset.title') }}</span>
      <span v-if="status?.state !== 'downloading'" :class="['text-xs text-neutral-500']">
        {{ statusLabel }}
      </span>
    </div>
    <GhostButton
      v-if="status?.state === 'installed'"
      size="sm"
      :label="t('settings.pages.providers.provider.sherpaw-transcription.asset.remove')"
      :disabled="busy"
      @click="remove"
    />
    <div v-else-if="status?.state !== 'bundled'" :class="['flex items-center gap-2']">
      <Button
        size="sm"
        :label="status?.state === 'downloading' ? t('settings.pages.providers.provider.sherpaw-transcription.asset.downloading') : t('settings.pages.providers.provider.sherpaw-transcription.asset.download')"
        :loading="busy || status?.state === 'downloading'"
        @click="download"
      />
      <GhostButton
        v-if="status?.state === 'downloading'"
        size="sm"
        :label="t('settings.pages.providers.provider.sherpaw-transcription.asset.cancel')"
        :loading="cancelling"
        @click="cancelDownload"
      />
    </div>
  </div>
  <div v-if="status?.state === 'downloading'" :class="['flex flex-col gap-2', 'w-full']">
    <div v-if="status.progress" :class="['flex justify-between gap-3', 'text-xs text-neutral-500']">
      <span>{{ status.progress.file }}</span>
      <span>
        {{ formatBytes(status.progress.loaded) }}
        <template v-if="status.progress.total">/ {{ formatBytes(status.progress.total) }}</template>
      </span>
    </div>
    <Progress
      :progress="downloadPercent ?? 0"
      role="progressbar"
      :aria-label="t('settings.pages.providers.provider.sherpaw-transcription.asset.title')"
      :aria-valuenow="downloadPercent"
      aria-valuemin="0"
      aria-valuemax="100"
    />
  </div>
  <p v-if="error || status?.error" role="alert" :class="['m-0 text-xs', 'text-red-600 dark:text-red-400']">
    <!-- A failed download also rejects with a raw message. The status failure explains it better, so it wins. -->
    {{ status?.error ? failureMessage(status.error) : error }}
  </p>
</template>
