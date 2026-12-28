<script setup lang="ts">
import type { MemoryEntry } from '@proj-airi/stage-ui/types/memory'

import { localClientKey } from '@proj-airi/stage-shared/memory-policy'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useChatMigrationStore } from '@proj-airi/stage-ui/stores/chat-migration'
import { useMemoryStore } from '@proj-airi/stage-ui/stores/memory'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useTrashStore } from '@proj-airi/stage-ui/stores/trash'
import { GhostButton } from '@proj-airi/ui'
import { intlFormat, parseISO } from 'date-fns'
import { storeToRefs } from 'pinia'
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'

import MemoryBrowser from '../../../components/memory-management/memory-browser.vue'

import { memorySearchKey } from './memory-long-term-memories.search'

const { t, locale } = useI18n()
const route = useRoute()
const router = useRouter()
const memory = useMemoryStore()
const client = inject(localClientKey, undefined)?.()
const receiptIds = new Map<string, string[]>()
const local = client && {
  scope: computed(() => client.status.value.partition),
  generation: computed(() => client.status.value.generation),
  health: computed(() => client.status.value.state === 'ready' ? 'ready' as const : 'unavailable' as const),
  capabilities: computed(() => ({ semantic: true, kinds: ['fact', 'episode', 'intention', 'relationship'] as const })),
  recallPaused: computed(() => !client.status.value.formation),
  request: client.request,
  readReceiptIds: (scope: string) => receiptIds.get(scope) ?? [],
  writeReceiptIds: (scope: string, ids: string[]) => receiptIds.set(scope, ids),
}
const { trackMemoryItemManaged } = useAnalytics()
const { cards, activeCardId } = storeToRefs(useAiriCardStore())
const key = 'settings.pages.modules.memory-long-term.local'
const source = ref<'account' | 'local'>('account')
const query = ref('')
const visibility = ref<'all' | 'shared' | 'personal'>('all')
const character = ref('')
const sharing = ref<string>()
const auth = useAuthStore()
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

const canBrowse = computed(() => local && client?.status.value.state === 'ready' && !importedIds.value)
const characters = computed(() => groups.value.filter(group => group.entries[0]?.persona))
const filtered = computed(() => {
  const term = query.value.trim().toLocaleLowerCase()
  return groups.value.flatMap((group) => {
    const persona = group.entries[0]?.persona
    if (visibility.value === 'shared' && persona)
      return []
    if (visibility.value === 'personal' && (!persona || (character.value && persona !== character.value)))
      return []
    const matches = group.entries.filter(entry => [entry.description, entry.body].some(value => value.toLocaleLowerCase().includes(term)))
    return matches.length ? [{ ...group, entries: matches }] : []
  })
})

watch([activeCardId, () => auth.userId, () => client?.status.value.generation, () => route.query.import], () => {
  receiptIds.clear()
  source.value = 'account'
  query.value = ''
  visibility.value = 'all'
  character.value = ''
  sharing.value = undefined
}, { flush: 'sync' })

watch([query, visibility, character, source, entries], () => {
  sharing.value = undefined
})

function makeGeneral(entry: MemoryEntry) {
  if (!entry.persona || sharing.value !== entry.id || !entries.value.includes(entry))
    return
  sharing.value = undefined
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
    <div v-if="canBrowse" role="group" :aria-label="t(`${key}.source`)" :class="['flex gap-1 rounded-xl bg-neutral-100 p-1 dark:bg-neutral-900']">
      <button
        v-for="item in (['account', 'local'] as const)" :key="item" type="button"
        :aria-pressed="source === item" :class="['flex-1 rounded-lg px-2 py-2 text-sm', source === item ? 'bg-white font-bold shadow-sm dark:bg-neutral-700' : 'font-medium text-neutral-600 hover:bg-neutral-200 dark:text-neutral-300 dark:hover:bg-neutral-800']"
        @click="source = item"
      >
        {{ t(item === 'account' ? `${key}.account` : `${key}.title`) }}
      </button>
    </div>
    <MemoryBrowser v-if="local && canBrowse && source === 'local'" :client="local" />
    <template v-else>
      <label :class="['flex items-center gap-2 rounded-xl bg-neutral-100 px-3 py-2 dark:bg-neutral-900']">
        <span aria-hidden="true" :class="['i-solar:magnifer-linear text-lg text-neutral-500']" />
        <input v-model="query" type="search" maxlength="256" :aria-label="t('settings.pages.modules.memory-long-term.management.search')" :placeholder="t('settings.pages.modules.memory-long-term.management.search')" :class="['min-w-0 flex-1 bg-transparent text-sm']">
      </label>
      <div :class="['flex flex-wrap items-center gap-2']">
        <button
          v-for="filter in (['all', 'shared', 'personal'] as const)" :key="filter" type="button"
          :aria-pressed="filter === visibility" :class="['rounded-lg px-3 py-2 text-sm', filter === visibility ? 'bg-primary-100 font-bold text-primary-800 dark:bg-primary-900 dark:text-primary-100' : 'bg-neutral-100 font-medium hover:bg-neutral-200 dark:bg-neutral-800 dark:hover:bg-neutral-700']"
          @click="visibility = filter"
        >
          {{ t(`${key}.${filter}`) }}
        </button>
        <select v-if="visibility === 'personal'" v-model="character" :aria-label="t(`${key}.character`)" :class="['min-w-0 max-w-full rounded-lg bg-neutral-100 px-2 py-2 text-sm sm:ml-auto dark:bg-neutral-800']">
          <option value="">
            {{ t(`${key}.everyone`) }}
          </option>
          <option v-for="card in characters" :key="card.key" :value="card.key">
            {{ card.title }}
          </option>
        </select>
      </div>
      <p v-if="!filtered.length" role="status" :class="['py-4 text-center text-sm text-neutral-500 dark:text-neutral-400']">
        {{ t(entries.length ? 'settings.pages.modules.memory-long-term.management.no-matches' : 'settings.pages.modules.memory-long-term.memories.empty') }}
      </p>
      <div v-if="importedIds" :class="['flex flex-wrap items-center', 'gap-2', 'rounded-xl', 'bg-primary-50 dark:bg-primary-900/20', 'px-4 py-2.5', 'text-sm']">
        <span :class="['min-w-0 flex-1']">{{ t('settings.pages.modules.memory-long-term.memories.import-filter', { count: entries.length }) }}</span>
        <GhostButton size="sm" @click="router.replace({ query: {} })">
          {{ t('settings.pages.modules.memory-long-term.memories.show-all') }}
        </GhostButton>
      </div>

      <section
        v-for="group in filtered"
        :key="group.key"
        :class="['flex flex-col', 'gap-2', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']"
      >
        <h2 :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
          <span :class="[group.icon, 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
          <span :class="['min-w-0 flex-1', 'truncate']">{{ group.title }}</span>
          <span :class="['text-xs', 'text-neutral-600 dark:text-neutral-300']">{{ group.entries.length }}</span>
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
              <span :class="['pt-0.5', 'text-xs', 'text-neutral-600 dark:text-neutral-300']">{{ timeOf(entry) }}</span>
              <div v-if="sharing === entry.id" :class="['mt-2 flex flex-wrap gap-2 text-sm']">
                <p>{{ t(`${key}.warning`) }}</p>
                <GhostButton size="sm" @click="sharing = undefined">
                  {{ t('settings.pages.modules.memory-long-term.management.cancel') }}
                </GhostButton>
                <GhostButton size="sm" @click="makeGeneral(entry)">
                  {{ t(`${key}.share`) }}
                </GhostButton>
              </div>
            </div>
            <GhostButton
              v-if="entry.persona"
              size="sm"
              icon="i-solar:global-linear"
              :aria-label="t('settings.pages.modules.memory-long-term.memories.make_general', { name: entry.description || entry.body })"
              :title="t('settings.pages.modules.memory-long-term.memories.make_general', { name: entry.description || entry.body })"
              @click="sharing = entry.id"
            />
            <GhostButton size="sm" icon="i-solar:trash-bin-minimalistic-linear" :aria-label="t('settings.pages.modules.memory-long-term.memories.forget', { name: entry.description || entry.body })" :title="t('settings.pages.modules.memory-long-term.memories.forget', { name: entry.description || entry.body })" @click="remove(entry)" />
          </li>
        </ul>
        <p v-else :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.modules.memory-long-term.memories.empty') }}
        </p>
      </section>
    </template>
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
