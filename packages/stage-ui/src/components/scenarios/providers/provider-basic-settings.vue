<script setup lang="ts">
import { useI18n } from 'vue-i18n'

defineProps<{
  title?: string
  description?: string
  onReset?: () => void
}>()

const { t } = useI18n()
</script>

<template>
  <div flex="~ col gap-6">
    <div flex="~ row" items-center justify-between>
      <div>
        <h2 class="text-lg text-neutral-500 md:text-2xl dark:text-neutral-400">
          {{ title || t('settings.pages.providers.common.section.basic.title') }}
        </h2>
        <div text="neutral-400 dark:neutral-500">
          <span>{{ description || t('settings.pages.providers.common.section.basic.description') }}</span>
        </div>
      </div>
      <button
        v-if="onReset"
        type="button"
        :title="t('settings.pages.providers.common.reset')"
        :aria-label="t('settings.pages.providers.common.reset')"
        flex items-center justify-center rounded-full p-2
        transition="all duration-250 ease-in-out"
        text="neutral-500 dark:neutral-400"
        bg="transparent dark:transparent hover:neutral-200 dark:hover:neutral-800 active:neutral-300 dark:active:neutral-700"
        @click="onReset"
      >
        <div i-solar:refresh-bold-duotone text-xl />
      </button>
    </div>
    <slot />
  </div>
</template>
