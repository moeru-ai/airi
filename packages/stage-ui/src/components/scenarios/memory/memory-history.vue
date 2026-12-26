<script setup lang="ts">
import type { MemoryEntry } from '../../../types/memory'

import { intlFormat } from 'date-fns'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{ entry: MemoryEntry }>()
const { t, locale } = useI18n()
const versions = computed(() => props.entry.history ? [props.entry, ...props.entry.history.toReversed()] : [props.entry])
</script>

<template>
  <ol :class="['flex flex-col gap-4', 'rounded-lg p-3', 'bg-neutral-50 dark:bg-neutral-950/60']">
    <li v-for="(version, index) in versions" :key="index" :class="['flex flex-col gap-1', 'text-sm break-words']">
      <div :class="['flex flex-wrap items-center gap-2', 'text-xs text-neutral-500 dark:text-neutral-400']">
        <span :class="['font-medium', index === 0 && 'text-primary-700 dark:text-primary-300']">
          {{ index === 0 ? t('settings.pages.modules.memory-long-term.memories.latest') : t('settings.pages.modules.memory-long-term.memories.previous') }}
        </span>
        <span>{{ intlFormat(version.updatedAt, { dateStyle: 'medium', timeStyle: 'short' }, { locale }) }}</span>
      </div>
      <p v-if="version.description && version.body !== version.description" :class="['font-medium']">
        {{ version.description }}
      </p>
      <p :class="['whitespace-pre-wrap']">
        {{ version.body }}
      </p>
      <blockquote v-if="version.requestSource?.quote" :class="['text-xs text-neutral-600 dark:text-neutral-300', 'whitespace-pre-wrap']">
        {{ t('settings.pages.modules.memory-long-term.memories.quote', { quote: version.requestSource.quote }) }}
      </blockquote>
      <blockquote v-if="version.source?.quote && version.source.quote !== version.requestSource?.quote" :class="['text-xs text-neutral-600 dark:text-neutral-300', 'whitespace-pre-wrap']">
        {{ t('settings.pages.modules.memory-long-term.memories.quote', { quote: version.source.quote }) }}
      </blockquote>
      <span v-if="!version.source?.quote && !version.requestSource?.quote" :class="['text-xs text-neutral-500 dark:text-neutral-400']">{{ t('settings.pages.modules.memory-long-term.memories.no-quote') }}</span>
    </li>
  </ol>
</template>
