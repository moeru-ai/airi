<script setup lang="ts">
import type { MemoryEntry, MemoryErasurePreview, MemoryRange } from '@proj-airi/stage-ui/types/memory'

import { MemoryErasure, MemoryHistory } from '@proj-airi/stage-ui/components/scenarios/memory/index'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useChatMigrationStore } from '@proj-airi/stage-ui/stores/chat-migration'
import { useMemoryStore } from '@proj-airi/stage-ui/stores/memory'
import { useMemoryErasureStore } from '@proj-airi/stage-ui/stores/memory-erasure'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useTrashStore } from '@proj-airi/stage-ui/stores/trash'
import { Alert, GhostButton, Skeleton } from '@proj-airi/ui'
import { intlFormat, parseISO } from 'date-fns'
import { storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'

import { memorySearchKey } from './memory-long-term-memories.search'

const { t, locale } = useI18n()
const route = useRoute()
const router = useRouter()
const auth = useAuthStore()
const memory = useMemoryStore()
const { trackMemoryItemManaged } = useAnalytics()
const { cards } = storeToRefs(useAiriCardStore())
const { deletedCharacterIds } = storeToRefs(useTrashStore())

const readState = ref<'loading' | 'ready' | 'failed'>('loading')
const listState = computed(() => readState.value === 'ready' && memory.loadFailed ? 'failed' : readState.value)

async function loadMemories(read: Promise<void>) {
  readState.value = 'loading'
  try {
    await read
    readState.value = 'ready'
  }
  catch {
    readState.value = 'failed'
  }
}

void loadMemories(memory.ready())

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
const entries = computed(() => memory.allEntries.filter(entry =>
  (!entry.persona || !deletedCharacterIds.value.has(entry.persona))
  && (!importedIds.value || importedIds.value.has(entry.id)),
))

const personas = computed(() => {
  const names = new Map<string, string>()
  for (const [id, card] of cards.value)
    names.set(id, card.name || id)
  for (const entry of entries.value) {
    if (entry.persona && !names.has(entry.persona))
      names.set(entry.persona, entry.persona)
  }
  return names
})

/** General memories first, then each character card, and any other card id that kept a memory. */
const groups = computed(() => {
  const all = [
    { key: 'general', title: t('settings.pages.modules.memory-long-term.memories.general'), icon: 'i-solar:global-bold-duotone', entries: entries.value.filter(entry => !entry.persona) },
    ...[...personas.value].map(([id, name]) => ({ key: id, title: name, icon: 'i-solar:user-rounded-bold-duotone', entries: entries.value.filter(entry => entry.persona === id) })),
  ]
  // The view of one import leaves out the groups that the import did not write to.
  return importedIds.value ? all.filter(group => group.entries.length > 0) : all
})

function timeOf(entry: MemoryEntry) {
  const format = (value: Date | number) => intlFormat(value, { dateStyle: 'medium' }, { locale: locale.value })
  return entry.date
    ? t('settings.pages.modules.memory-long-term.memories.said-on', { date: format(parseISO(entry.date)) })
    : t('settings.pages.modules.memory-long-term.memories.saved-on', { date: format(entry.updatedAt) })
}

const historyId = ref<string>()
const changingId = ref<string>()
const failedId = ref<string>()
const reviewId = ref<string>()
const expanded = ref(false)
const preview = shallowRef<MemoryErasurePreview>()
const issue = ref<'expired' | 'failed'>()
const erasing = ref(false)
const refreshing = ref(false)
let request = 0

async function change(entry: MemoryEntry, action: 'share' | 'pause' | 'restore') {
  if (changingId.value || reviewId.value || entry.erasurePending)
    return
  failedId.value = undefined
  changingId.value = entry.id
  try {
    if (action === 'share') {
      await memory.makeGeneral(entry)
      trackMemoryItemManaged({ item_type: 'memory', action: 'made_general' })
    }
    else if (!await memory.setDisabled(entry.id, action === 'pause')) {
      failedId.value = entry.id
    }
  }
  catch {
    failedId.value = entry.id
  }
  finally {
    changingId.value = undefined
  }
}

function closeReview() {
  if (reviewId.value && !erasing.value)
    useMemoryErasureStore().cancelErasure()
  request++
  refreshing.value = false
  reviewId.value = undefined
  issue.value = undefined
  preview.value = undefined
}

onScopeDispose(closeReview)

watch(entries, (items, previous) => {
  if (!reviewId.value)
    return
  const current = items.find(item => item.id === reviewId.value)
  if (!current || current.erasurePending !== previous.find(item => item.id === reviewId.value)?.erasurePending)
    closeReview()
})

watch(() => auth.userId, () => {
  closeReview()
  historyId.value = undefined
  failedId.value = undefined
})

async function review(id: string, wider = false, selectedMemoryIds?: string[]) {
  if (erasing.value || refreshing.value || changingId.value)
    return
  // Keep the previous preview during a refinement. Only unchanged passages retain their selections.
  if (selectedMemoryIds && preview.value?.id === id && expanded.value === wider)
    refreshing.value = true
  else
    closeReview()
  const current = request
  failedId.value = undefined
  historyId.value = undefined
  reviewId.value = id
  expanded.value = wider
  try {
    const result = await useMemoryErasureStore().previewErasure(id, wider, selectedMemoryIds)
    if (current === request)
      preview.value = result
  }
  catch {
    if (current === request)
      issue.value = 'failed'
  }
  finally {
    if (current === request)
      refreshing.value = false
  }
}

async function erase(selected: string[], ranges: Record<string, MemoryRange>) {
  if (erasing.value || refreshing.value || !preview.value || issue.value)
    return
  erasing.value = true
  try {
    if (await useMemoryErasureStore().erase(preview.value, selected, ranges)) {
      closeReview()
      trackMemoryItemManaged({ item_type: 'memory', action: 'deleted' })
    }
    else {
      issue.value = 'expired'
    }
  }
  catch {
    issue.value = 'failed'
  }
  finally {
    erasing.value = false
  }
}
</script>

<template>
  <div :class="['flex flex-col gap-4']">
    <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.memory-long-term.memories.description') }}
    </p>

    <Alert v-if="memory.pendingErasureCount" live="polite">
      {{ t('settings.pages.modules.memory-long-term.memories.pending', { count: memory.pendingErasureCount }) }}
    </Alert>

    <div v-if="listState === 'ready' && importedIds" :class="['flex flex-wrap items-center', 'gap-2', 'rounded-xl', 'bg-primary-50 dark:bg-primary-900/20', 'px-4 py-2.5', 'text-sm']">
      <span :class="['min-w-0 flex-1']">{{ t('settings.pages.modules.memory-long-term.memories.import-filter', { count: entries.length }) }}</span>
      <GhostButton size="sm" @click="router.replace({ query: {} })">
        {{ t('settings.pages.modules.memory-long-term.memories.show-all') }}
      </GhostButton>
    </div>

    <div v-if="listState === 'loading'" :class="['flex flex-col gap-2 p-4']" role="status" :aria-label="t('settings.pages.modules.memory-long-term.memories.loading')">
      <Skeleton animation="none" :class="['h-5 w-1/3']" />
      <Skeleton animation="none" :class="['h-24 w-full']" />
    </div>
    <Alert v-else-if="listState === 'failed'" tone="danger" live="polite">
      {{ t('settings.pages.modules.memory-long-term.memories.load-failed') }}
      <template #actions>
        <GhostButton size="sm" @click="loadMemories(memory.reload())">
          {{ t('settings.pages.modules.memory-long-term.memories.retry-load') }}
        </GhostButton>
      </template>
    </Alert>
    <section
      v-for="group in listState === 'ready' ? groups : []"
      :key="group.key"
      :class="['flex flex-col gap-2', 'rounded-xl bg-neutral-50 dark:bg-neutral-800/60', 'p-4']"
    >
      <h2 :class="['flex items-center gap-2', 'text-sm font-medium']">
        <span :class="[group.icon, 'text-lg text-primary-500 dark:text-primary-400']" aria-hidden="true" />
        <span :class="['min-w-0 flex-1 truncate']">{{ group.title }}</span>
        <span :class="['text-xs text-neutral-500 dark:text-neutral-400']">{{ group.entries.length }}</span>
      </h2>
      <ul v-if="group.entries.length" :class="['flex flex-col gap-2']">
        <li
          v-for="entry in group.entries"
          :key="entry.id"
          :data-settings-search="memorySearchKey(entry)"
          :class="['flex min-w-0 flex-col gap-2', 'rounded-lg bg-white dark:bg-neutral-900/60', 'px-3 py-2.5']"
        >
          <Alert v-if="entry.erasurePending" tone="warning" actions-placement="bottom">
            {{ t('settings.pages.modules.memory-long-term.memories.pending-source') }}
            <template v-if="reviewId !== entry.id" #actions>
              <GhostButton size="sm" :disabled="!!changingId || !!reviewId" @click="review(entry.id)">
                {{ t('settings.pages.modules.memory-long-term.memories.review-source') }}
              </GhostButton>
            </template>
          </Alert>
          <div v-else :class="['flex flex-wrap items-center gap-2', 'text-xs text-neutral-500 dark:text-neutral-400']">
            <span v-if="entry.disabled" :class="['font-medium text-orange-700 dark:text-orange-300']">{{ t('settings.pages.modules.memory-long-term.memories.paused') }}</span>
            <span>{{ timeOf(entry) }}</span>
          </div>
          <div v-if="!entry.erasurePending" :class="['text-sm break-words']">
            <span v-if="entry.description" :class="['font-medium']">{{ entry.description }}</span>
            <p v-if="entry.body !== entry.description" :class="['whitespace-pre-wrap']">
              {{ entry.body }}
            </p>
          </div>
          <div v-if="!entry.erasurePending && reviewId !== entry.id" :class="['flex flex-wrap items-center gap-1']">
            <GhostButton
              v-if="entry.history?.length || entry.source?.quote || entry.requestSource?.quote"
              size="sm" :active="historyId === entry.id" :aria-expanded="historyId === entry.id"
              :disabled="!!reviewId"
              :icon="historyId === entry.id ? 'i-solar:alt-arrow-up-linear' : 'i-solar:alt-arrow-down-linear'" icon-position="end"
              @click="historyId = historyId === entry.id ? undefined : entry.id"
            >
              {{ t('settings.pages.modules.memory-long-term.memories.history') }}
            </GhostButton>
            <GhostButton
              size="sm"
              :loading="changingId === entry.id" :disabled="!!changingId || !!reviewId"
              @click="change(entry, entry.disabled ? 'restore' : 'pause')"
            >
              {{ entry.disabled ? t('settings.pages.modules.memory-long-term.memories.restore') : t('settings.pages.modules.memory-long-term.memories.pause') }}
            </GhostButton>
            <GhostButton
              v-if="entry.persona && !entry.disabled"
              size="sm" icon="i-solar:global-linear"
              :aria-label="t('settings.pages.modules.memory-long-term.memories.make_general', { name: entry.description || entry.body })"
              :title="t('settings.pages.modules.memory-long-term.memories.make_general', { name: entry.description || entry.body })"
              :disabled="!!changingId || !!reviewId"
              @click="change(entry, 'share')"
            />
            <GhostButton
              size="sm" icon="i-solar:trash-bin-minimalistic-linear"
              :aria-label="t('settings.pages.modules.memory-long-term.memories.forget', { name: entry.description || entry.body })"
              :title="t('settings.pages.modules.memory-long-term.memories.review')" :disabled="!!changingId || !!reviewId"
              :class="['ms-auto']"
              @click="review(entry.id)"
            />
          </div>
          <Alert v-if="failedId === entry.id" tone="warning" live="polite">
            {{ t('settings.pages.modules.memory-long-term.memories.change-failed') }}
          </Alert>
          <MemoryHistory v-if="!entry.erasurePending && historyId === entry.id" :entry="entry" />
          <MemoryErasure
            v-if="reviewId === entry.id"
            :pending-source="entry.erasurePending"
            :preview="preview" :busy="erasing" :refreshing="refreshing" :error="issue" :expanded="expanded" :names="personas"
            @refine="review(entry.id, expanded, $event)"
            @review="review(entry.id, $event)" @cancel="closeReview" @confirm="erase"
          />
        </li>
      </ul>
      <p v-else :class="['text-xs text-neutral-500 dark:text-neutral-400']">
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
