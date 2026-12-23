<script setup lang="ts">
import type { useChatStore } from '../../../../stores/chat'

import { reactive } from 'vue'

import TaskContextPanel from './task-context-panel.vue'

type View = ReturnType<typeof useChatStore>['taskContexts']

function example(mode: 'off' | 'empty' | 'ready' | 'paused' | 'saving') {
  const ready = mode === 'ready'
  const trip = reactive({
    candidates: [{ id: 'rail', preview: 'The last train leaves at 20:30.' }],
    references: [{ key: 'hotel', active: true }, { key: 'taxi', active: false }],
  })
  const state = reactive({
    available: true,
    enabled: mode !== 'off',
    selectedId: ready ? 'trip' : undefined,
    tasks: ready
      ? [
          { id: 'trip', label: 'Weekend plans', incomplete: false },
          { id: 'book', label: 'Reading notes', incomplete: false },
          { id: 'draft', label: 'Draft', incomplete: true },
        ]
      : [],
    error: mode === 'paused' ? 'Unavailable' : undefined,
    get exactEvidence() {
      return this.selectedId === 'trip' ? trip : { candidates: [], references: [] }
    },
  } satisfies View)

  return {
    sessionId: mode,
    state,
    async enable() { state.enabled = true },
    async disable() { state.enabled = false },
    async select(id: string) { state.selectedId = id },
    async create(label: string) {
      const id = crypto.randomUUID()
      if (mode === 'saving')
        return Promise.withResolvers<typeof id>().promise
      state.tasks.push({ id, label, incomplete: false })
      state.selectedId = id
      return id
    },
    async pin(key: string) {
      trip.references.push({ key, active: true })
      trip.candidates = []
    },
    async revoke(key: string) {
      const record = trip.references.find(row => row.key === key)
      if (record)
        record.active = false
    },
  }
}

const off = example('off')
const empty = example('empty')
const ready = example('ready')
const paused = example('paused')
const saving = example('saving')
</script>

<template>
  <Story title="Task working sets" group="chat" :layout="{ type: 'grid', width: 420, height: 272 }">
    <Variant id="off" title="Before activation">
      <TaskContextPanel v-bind="off" />
    </Variant>
    <Variant id="empty" title="First task">
      <TaskContextPanel v-bind="empty" />
    </Variant>
    <Variant id="ready" title="Active task and exact references">
      <TaskContextPanel v-bind="ready" />
    </Variant>
    <Variant id="paused" title="Unreadable task data">
      <TaskContextPanel v-bind="paused" />
    </Variant>
    <Variant id="saving" title="Create a task to see the pending action">
      <TaskContextPanel v-bind="saving" />
    </Variant>
  </Story>
</template>
