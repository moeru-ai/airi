<script setup lang="ts">
import type { MemoryEntry } from '../../../types/memory'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { memoryKnowledgeOf } from '../../../libs/memory-knowledge'

const props = defineProps<{ entry: MemoryEntry }>()
const { t } = useI18n()
const knowledge = computed(() => memoryKnowledgeOf(props.entry))
const KEY = 'settings.pages.modules.memory-long-term.memories.knowledge'
const EMPTY_FIELDS = Object.freeze([])
const fields = computed(() => {
  const value = knowledge.value
  if (!value)
    return EMPTY_FIELDS
  if (value.kind === 'lesson') {
    return [
      { labelKey: `${KEY}.situation`, text: value.situation },
      { labelKey: `${KEY}.mistake`, text: value.mistake },
      { labelKey: `${KEY}.correction`, text: value.correction },
      { labelKey: `${KEY}.applies-when`, text: value.appliesWhen },
      { labelKey: `${KEY}.evidence`, text: value.evidence },
    ]
  }
  return [
    { labelKey: `${KEY}.content`, text: value.content },
    { labelKey: `${KEY}.evidence`, text: value.evidence },
  ]
})
</script>

<template>
  <div v-if="knowledge" :class="['flex flex-col', 'gap-2', 'pt-1']">
    <div :class="['flex flex-wrap items-center', 'gap-x-2 gap-y-1', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
      <span :class="['font-medium', 'text-primary-600 dark:text-primary-400']">{{ t(`${KEY}.kinds.${knowledge.kind}`) }}</span>
      <span :class="['break-words']">{{ knowledge.topic }}</span>
      <span>{{ t(`${KEY}.importance.${knowledge.importance}`) }}</span>
    </div>
    <p v-if="knowledge.tags.length" :class="['text-xs', 'break-words', 'text-neutral-500 dark:text-neutral-400']">
      {{ knowledge.tags.map(tag => `#${tag}`).join(' ') }}
    </p>
    <dl :class="['flex flex-col', 'gap-2', 'text-sm']">
      <div v-for="field in fields" :key="field.labelKey">
        <dt :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t(field.labelKey) }}
        </dt>
        <dd :class="['whitespace-pre-wrap break-words']">
          {{ field.text }}
        </dd>
      </div>
    </dl>
  </div>
  <p v-else-if="entry.body !== entry.description" :class="['pt-1', 'text-sm', 'whitespace-pre-wrap break-words']">
    {{ entry.body }}
  </p>
</template>
