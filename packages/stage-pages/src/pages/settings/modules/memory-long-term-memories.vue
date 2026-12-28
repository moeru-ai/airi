<script setup lang="ts">
import type { MemoryEntry } from '@proj-airi/stage-ui/types/memory'

import { localClientKey } from '@proj-airi/stage-shared/memory-policy'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useChatMigrationStore } from '@proj-airi/stage-ui/stores/chat-migration'
import { useMemoryStore } from '@proj-airi/stage-ui/stores/memory'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useTrashStore } from '@proj-airi/stage-ui/stores/trash'
import { GhostButton } from '@proj-airi/ui'
import { intlFormat, parseISO } from 'date-fns'
import { storeToRefs } from 'pinia'
import { computed, inject } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'

import MemoryBrowser from '../../../components/memory-management/memory-browser.vue'

import { memorySearchKey } from './memory-long-term-memories.search'

const { t, locale } = useI18n()
const route = useRoute()
const router = useRouter()
const memory = useMemoryStore()
const client = inject(localClientKey, undefined)?.()
const local = client && {
  scope: computed(() => client.status.value.partition),
  generation: computed(() => client.status.value.generation),
  health: computed(() => client.status.value.state === 'ready' ? 'ready' as const : 'unavailable' as const),
  capabilities: computed(() => ({ semantic: true, kinds: ['fact', 'episode', 'intention', 'relationship'] as const })),
  recallPaused: computed(() => !client.status.value.formation),
  request: client.request,
}
const { trackMemoryItemManaged } = useAnalytics()
const { cards } = storeToRefs(useAiriCardStore())
const { deletedCharacterIds } = storeToRefs(useTrashStore())

/**
 * The entries of one import from another AI app, when the address names it with `?import=<id>`. The page of the import
 * links here with it. The import store starts only for such an address, because it also starts the chat session store.
 */
const importedIds = computed(() => {
  const id = route.query.import
  if (typeof id !== 'string')
    return undefined
  return new Set(useChatMigrationStore().batches.find(batch => batch.id === id)?.memoryIds)
})
// The memories of a character in Recently deleted come back with it, so the list hides them until then.
const entries = computed(() => memory.entries.filter(entry =>
  (!entry.persona || !deletedCharacterIds.value.has(entry.persona))
  && (!importedIds.value || importedIds.value.has(entry.id)),
))

/** General memories first, then each character card, and any other card id that kept a memory. */
const groups = computed(() => {
  const personas = new Map<string, string>()
  for (const [id, card] of cards.value)
    personas.set(id, card.name || id)
  for (const entry of entries.value) {
    if (entry.persona && !personas.has(entry.persona))
      personas.set(entry.persona, entry.persona)
  }
  const all = [
    { key: 'general', title: t('settings.pages.modules.memory-long-term.memories.general'), icon: 'i-solar:global-bold-duotone', entries: entries.value.filter(entry => !entry.persona) },
    ...[...personas].map(([id, name]) => ({ key: id, title: name, icon: 'i-solar:user-rounded-bold-duotone', entries: entries.value.filter(entry => entry.persona === id) })),
  ]
  // The view of one import leaves out the groups that the import did not write to.
  return importedIds.value ? all.filter(group => group.entries.length > 0) : all
})

/**
 * The time under an entry. An imported fact has the day when the owner said it. Each other entry has only the time
 * of its last change.
 */
function timeOf(entry: MemoryEntry) {
  const format = (value: Date | number) => intlFormat(value, { dateStyle: 'medium' }, { locale: locale.value })
  return entry.date
    ? t('settings.pages.modules.memory-long-term.memories.said-on', { date: format(parseISO(entry.date)) })
    : t('settings.pages.modules.memory-long-term.memories.saved-on', { date: format(entry.updatedAt) })
}

function makeGeneral(entry: MemoryEntry) {
  void memory.makeGeneral(entry)
  trackMemoryItemManaged({ item_type: 'memory', action: 'made_general' })
}

function remove(entry: MemoryEntry) {
  void memory.remove(entry)
  trackMemoryItemManaged({ item_type: 'memory', action: 'deleted' })
}
</script>

<template>
  <div :class="['flex flex-col', 'gap-4']">
    <section v-if="local && client?.status.value.enabled && !importedIds" :class="['flex flex-col', 'gap-3']">
      <h2>{{ t('settings.pages.modules.memory-long-term.local.title') }}</h2>
      <MemoryBrowser :client="local" />
    </section>
    <h2 v-if="local && client?.status.value.enabled && !importedIds">
      {{ t('settings.pages.modules.memory-long-term.local.account') }}
    </h2>
    <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.memory-long-term.memories.description') }}
    </p>

    <div v-if="importedIds" :class="['flex flex-wrap items-center', 'gap-2', 'rounded-xl', 'bg-primary-50 dark:bg-primary-900/20', 'px-4 py-2.5', 'text-sm']">
      <span :class="['min-w-0 flex-1']">{{ t('settings.pages.modules.memory-long-term.memories.import-filter', { count: entries.length }) }}</span>
      <GhostButton size="sm" @click="router.replace({ query: {} })">
        {{ t('settings.pages.modules.memory-long-term.memories.show-all') }}
      </GhostButton>
    </div>

    <section
      v-for="group in groups"
      :key="group.key"
      :class="['flex flex-col', 'gap-2', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']"
    >
      <h2 :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
        <span :class="[group.icon, 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
        <span :class="['min-w-0 flex-1', 'truncate']">{{ group.title }}</span>
        <span :class="['text-xs', 'text-neutral-400 dark:text-neutral-500']">{{ group.entries.length }}</span>
      </h2>
      <ul v-if="group.entries.length" :class="['flex flex-col', 'gap-2']">
        <li
          v-for="entry in group.entries"
          :key="entry.id"
          :data-settings-search="memorySearchKey(entry)"
          :class="['flex items-start', 'gap-3', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2.5']"
        >
          <div :class="['min-w-0 flex-1', 'flex flex-col', 'gap-0.5']">
            <span v-if="entry.description" :class="['text-sm font-medium', 'break-words']">{{ entry.description }}</span>
            <!-- A fact that fits in its index line has the same text as its body. The row then shows it one time. -->
            <p v-if="entry.body !== entry.description" :class="['pt-1', 'text-sm', 'whitespace-pre-wrap break-words']">
              {{ entry.body }}
            </p>
            <span :class="['pt-0.5', 'text-xs', 'text-neutral-400 dark:text-neutral-500']">{{ timeOf(entry) }}</span>
          </div>
          <GhostButton
            v-if="entry.persona"
            size="sm"
            icon="i-solar:global-linear"
            :aria-label="t('settings.pages.modules.memory-long-term.memories.make_general', { name: entry.description || entry.body })"
            :title="t('settings.pages.modules.memory-long-term.memories.make_general', { name: entry.description || entry.body })"
            @click="makeGeneral(entry)"
          />
          <GhostButton size="sm" icon="i-solar:trash-bin-minimalistic-linear" :aria-label="t('settings.pages.modules.memory-long-term.memories.forget', { name: entry.description || entry.body })" :title="t('settings.pages.modules.memory-long-term.memories.forget', { name: entry.description || entry.body })" @click="remove(entry)" />
        </li>
      </ul>
      <p v-else :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.modules.memory-long-term.memories.empty') }}
      </p>
    </section>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.memories.title
  subtitleKey: settings.pages.memory.title
  stageTransition:
    name: slide
</route>
