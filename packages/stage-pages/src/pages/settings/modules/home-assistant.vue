<script setup lang="ts">
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
</script>

<template>
  <div
    :class="[
      'min-h-60',
      'flex flex-col items-center justify-center gap-4',
      'rounded-xl',
      'bg-neutral-50',
      'p-8',
      'text-center',
      'dark:bg-[rgba(0,0,0,0.3)]',
    ]"
  >
    <div
      :class="[
        'i-solar:home-smile-bold-duotone',
        'animate-pulse',
        'text-6xl text-neutral-300',
        'dark:text-neutral-700',
      ]"
    />
    <div class="flex flex-col gap-2">
      <h2
        :class="[
          'text-2xl text-neutral-600 font-bold',
          'dark:text-neutral-400',
        ]"
      >
        {{ t('settings.pages.modules.home-assistant.title') }}
      </h2>
      <p class="max-w-md text-neutral-500 dark:text-neutral-500">
        {{ t('settings.wip.description') }}
      </p>
    </div>
  </div>

  <div
    v-motion
    :class="[
      'pointer-events-none',
      'fixed bottom-0 right--5 top-[calc(100dvh-15rem)] z--1',
      'size-60',
      'flex items-center justify-center',
      'text-neutral-200/50',
      'dark:text-neutral-600/20',
    ]"
    :initial="{ scale: 0.9, opacity: 0, x: 20 }"
    :enter="{ scale: 1, opacity: 1, x: 0 }"
    :duration="500"
  >
    <div class="i-solar:home-smile-bold-duotone text-60" />
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.home-assistant.title
  subtitleKey: settings.title
  stageTransition:
    name: slide
</route>
