<script setup lang="ts">
import { CHAT_MIGRATION_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { useMemoryStore } from '@proj-airi/stage-ui/stores/memory'
import { FieldCheckbox } from '@proj-airi/ui'
import { storeToRefs } from 'pinia'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink } from 'vue-router'

import LocalSettings from '../../../components/memory-management/local-settings.vue'

const { t } = useI18n()
const { enabled } = storeToRefs(useMemoryStore())
const featureFlags = useFeatureFlagsStore()

/** The pages that this page opens. The import from another AI app shows only while its rollout flag is on. */
const entries = computed(() => [
  {
    to: '/settings/modules/memory-long-term-memories',
    icon: 'i-solar:notebook-bookmark-bold-duotone',
    title: t('settings.pages.modules.memory-long-term.memories.entry.title'),
    description: t('settings.pages.modules.memory-long-term.memories.entry.description'),
  },
  {
    to: '/settings/modules/memory-long-term-recipes',
    icon: 'i-solar:book-bookmark-bold-duotone',
    title: t('settings.pages.modules.memory-long-term.recipes.entry.title'),
    description: t('settings.pages.modules.memory-long-term.recipes.entry.description'),
  },
  ...(featureFlags.isEnabled(CHAT_MIGRATION_FLAG.key)
    ? [{
        to: '/settings/data/migrate',
        icon: 'i-solar:import-bold-duotone',
        title: t('settings.pages.data.migrate.title'),
        description: t('settings.pages.data.migrate.description'),
      }]
    : []),
])
</script>

<template>
  <div :class="['flex flex-col', 'gap-4']">
    <div :class="['rounded-xl', 'bg-neutral-100 dark:bg-neutral-900', 'flex flex-col gap-5 p-4']">
      <FieldCheckbox v-model="enabled" :label="t('settings.pages.modules.memory-long-term.enable')" :description="t('settings.pages.modules.memory-long-term.enable-description')" />
      <LocalSettings />
    </div>
    <RouterLink
      v-for="entry in entries"
      :key="entry.to"
      :to="entry.to"
      :class="['rounded-lg', 'bg-neutral-50 dark:bg-neutral-800', 'p-4', 'flex items-center', 'gap-3', 'transition-colors', 'hover:bg-neutral-100 dark:hover:bg-neutral-700']"
    >
      <div :class="[entry.icon, 'text-2xl', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
      <div :class="['flex-1', 'flex flex-col', 'gap-1']">
        <span :class="['text-lg font-medium']">{{ entry.title }}</span>
        <span :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">{{ entry.description }}</span>
      </div>
      <div :class="['i-solar:alt-arrow-right-linear', 'text-neutral-400']" aria-hidden="true" />
    </RouterLink>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.memory.title
  subtitleKey: settings.title
  descriptionKey: settings.pages.memory.description
  icon: i-solar:leaf-bold-duotone
  settingsEntry: true
  order: 5
  stageTransition:
    name: slide
</route>
