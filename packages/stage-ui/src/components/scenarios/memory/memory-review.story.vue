<script setup lang="ts">
import type { MemoryEntry, MemoryErasurePreview } from '../../../types/memory'

import { computed, ref } from 'vue'

import MemoryErasure from './memory-erasure.vue'
import MemoryHistory from './memory-history.vue'

const entry: MemoryEntry = {
  id: 'budget',
  persona: 'a',
  description: 'Drawing budget',
  body: 'The budget is 5,000.',
  updatedAt: 1722600000000,
  source: { sessionId: 'fixture', messageId: 'budget-change', quote: 'Change the budget to 5,000.' },
  history: [
    { description: 'Initial budget', body: 'The budget is 3,000.', updatedAt: 1722500000000 },
    { description: 'Second estimate', body: 'The budget is 4,000.', updatedAt: 1722550000000 },
  ],
}

const names = new Map([['a', 'Atelier'], ['b', 'Notebook']])
const preview: MemoryErasurePreview = {
  id: entry.id,
  token: 'fixture',
  targets: [
    { key: 'budget', kind: 'memory', persona: 'a', text: entry.body },
    { key: 'linked', kind: 'message', persona: 'a', text: 'Due Monday. Budget 5,000.', range: { start: 12, end: 25 } },
  ],
  candidates: [{ key: 'note', kind: 'message', persona: 'a', text: 'Send the drawing by Monday. The estimate is 5,000.', manual: true }],
}

const expanded = ref(false)
const result = ref('')
const current = computed<MemoryErasurePreview>(() => expanded.value
  ? { ...preview, candidates: [...preview.candidates, { key: 'extra', kind: 'memory', persona: 'b', text: 'Estimated cost 5,000.' }] }
  : preview)
</script>

<template>
  <Story title="Memory review" group="misc">
    <Variant id="history" title="Current and previous versions">
      <MemoryHistory :entry="entry" />
    </Variant>
    <Variant id="review" title="Select related passages">
      <MemoryErasure
        :names="names" :preview="current" :expanded="expanded" :busy="false"
        @review="expanded = $event"
        @confirm="(keys, ranges) => result = JSON.stringify({ keys, ranges })"
        @cancel="result = 'Cancelled'"
      />
      <output>{{ result }}</output>
    </Variant>
    <Variant id="empty" title="No candidates">
      <MemoryErasure :names="names" :preview="{ ...preview, candidates: [] }" :expanded="false" :busy="false" />
    </Variant>
    <Variant id="missing" title="Original message already removed">
      <MemoryErasure :names="names" :preview="{ ...preview, targets: [], candidates: [] }" pending-source :expanded="false" :busy="false" />
    </Variant>
    <Variant id="loading" title="Loading">
      <MemoryErasure :names="names" :expanded="false" :busy="false" />
    </Variant>
    <Variant id="expired" title="Stale selection">
      <MemoryErasure :names="names" error="expired" :expanded="false" :busy="false" />
    </Variant>
    <Variant id="failed" title="Failed to read">
      <MemoryErasure :names="names" error="failed" :expanded="false" :busy="false" />
    </Variant>
  </Story>
</template>
