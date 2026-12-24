<script setup lang="ts">
import { useMagicKeys } from '@vueuse/core'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const { current } = useMagicKeys()
const pressedKeys = computed(() => Array.from(current))
</script>

<template>
  <div :class="['min-h-40 flex flex-wrap items-center justify-center gap-2', 'rounded-xl bg-neutral-50 p-6 dark:bg-neutral-900']">
    <p v-if="!pressedKeys.length" :class="['m-0 text-sm text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.system.sections.section.developer.sections.section.use-magic-keys.empty') }}
    </p>
    <kbd
      v-for="pressedKey in pressedKeys"
      :key="pressedKey"
      :class="['rounded-lg bg-primary-500/15 px-4 py-2', 'font-mono text-primary-700 dark:text-primary-200']"
    >
      {{ pressedKey }}
    </kbd>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.system.sections.section.developer.sections.section.use-magic-keys.title
  subtitleKey: tamagotchi.settings.devtools.title
</route>
