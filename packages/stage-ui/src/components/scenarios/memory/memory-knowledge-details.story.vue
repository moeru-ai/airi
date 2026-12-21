<script setup lang="ts">
import type { MemoryEntry } from '../../../types/memory'

import MemoryKnowledgeDetails from './memory-knowledge-details.vue'

import { encodeMemoryKnowledge } from '../../../libs/memory-knowledge'

const entries: Array<{ id: string, entry: MemoryEntry }> = [
  { id: 'plain', entry: { id: 'plain', description: 'Favorite drink', body: 'Jasmine tea.', updatedAt: 0 } },
  { id: 'preference', entry: {
    id: 'preference',
    description: 'Conversation preference',
    updatedAt: 0,
    body: encodeMemoryKnowledge({
      kind: 'preference',
      topic: 'Conversation',
      tags: ['tone', 'short replies'],
      importance: 'normal',
      content: 'Use a gentle tone and keep replies short.',
      evidence: 'The owner requested this tone.',
    }, null),
  } },
  { id: 'lesson', entry: {
    id: 'lesson',
    description: 'Confirm the time zone',
    updatedAt: 0,
    body: encodeMemoryKnowledge({
      kind: 'lesson',
      topic: 'Planning',
      tags: ['calendar'],
      importance: 'high',
      situation: 'Planning a meeting.',
      mistake: 'Assumed a time zone.',
      correction: 'Ask which time zone applies.',
      evidence: 'The owner corrected the meeting time.',
      appliesWhen: 'A schedule has no time zone.',
    }, { sessionId: 'example-chat', turnId: 'example-turn' }),
  } },
]
</script>

<template>
  <Story title="Memory / Organized knowledge" :layout="{ type: 'single', iframe: true }">
    <Variant v-for="state in entries" :id="state.id" :key="state.id" :title="state.id">
      <div :class="['max-w-lg', 'p-4', 'bg-white dark:bg-neutral-900', 'text-neutral-900 dark:text-neutral-100']">
        <h3 :class="['text-sm font-medium']">
          {{ state.entry.description }}
        </h3>
        <MemoryKnowledgeDetails :entry="state.entry" />
      </div>
    </Variant>
  </Story>
</template>
