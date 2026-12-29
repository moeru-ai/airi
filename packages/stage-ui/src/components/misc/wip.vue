<script setup lang="ts">
import { Callout } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
</script>

<template>
  <Callout theme="orange">
    <template #label>
      <div
        :class="[
          'flex items-center gap-2',
          'text-orange-600',
          'dark:text-orange-400',
        ]"
      >
        <div class="i-solar:usb-circle-bold-duotone text-xl" />
        <span class="font-semibold">
          {{ t('settings.wip.title') }}
        </span>
      </div>
    </template>
    <p class="text-sm text-neutral-700 dark:text-neutral-300">
      {{ t('settings.wip.description') }}
    </p>
  </Callout>
</template>
