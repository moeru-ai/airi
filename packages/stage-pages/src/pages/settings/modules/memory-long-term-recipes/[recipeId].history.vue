<script setup lang="ts">
import type { RecipeFields, RecipeHistory, RecipeHistoryEntry } from '@proj-airi/stage-ui/stores/recipes'

import { PROFILE_CHAT_SCOPE_ID } from '@proj-airi/stage-shared/storage'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { storageOf } from '@proj-airi/stage-ui/libs/bubble-cards/recipe-card-check'
import { changedKeys, recipeContentOf } from '@proj-airi/stage-ui/libs/recipe-content'
import { useRecipeStorageStore } from '@proj-airi/stage-ui/stores/recipe-storage'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { momentLabel, scrollParentOf } from '@proj-airi/stage-ui/utils'
import { Button, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { intlFormat } from 'date-fns'
import { pick } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute } from 'vue-router'
import { toast } from 'vue-sonner'

import RecipeChanges from '../components/recipe-changes.vue'

import { useRecipeApproval } from '../../../../composables/use-recipe-approval'
import { recipeDrafts } from '../components/recipe-drafts'
import { useRecipeFieldLabels } from '../components/recipe-field-labels'

/** One line of the list: an entry of the history, or the change that waits for approval. */
interface HistoryRow {
  key: string
  at: number
  source: RecipeHistoryEntry['source']
  restored?: number
  /** What the row compares with. Without it, there is nothing to compare, and the row does not open. */
  before?: RecipeFields
  /** The oldest entry has no entry before it, so it compares with what the recipe does now. */
  comparesWithCurrent?: boolean
  after: RecipeFields
  state: 'waiting' | 'current' | 'past'
  /** Set on a rejected change while its row folds away. */
  gone?: boolean
}

const { t, locale } = useI18n()
const route = useRoute()
const recipesStore = useRecipesStore()
const recipeStorage = useRecipeStorageStore()
const { recipes } = storeToRefs(recipesStore)
const { trackMemoryItemManaged } = useAnalytics()
const approveRecipe = useRecipeApproval()
const fieldLabels = useRecipeFieldLabels()
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)

const recipeId = computed(() => String((route.params as { recipeId?: string }).recipeId ?? ''))
const root = useTemplateRef<HTMLElement>('root')
const status = ref<'loading' | 'ready' | 'failed'>('loading')
const history = shallowRef<RecipeHistory>({ entries: [] })
const rows = shallowRef<HistoryRow[]>([])
const now = ref(Date.now())
const opened = ref(new Set<string>())
/** The key of an approved change, by the time of its entry. The entry takes over the row, so an open row stays open. */
const approvedKeys = new Map<number, string>()
let approvingKey: string | undefined

function rowsOf({ entries, waiting }: RecipeHistory): HistoryRow[] {
  const current = entries[0]?.content
  const past = entries.map<HistoryRow>((entry, index) => {
    const comparesWithCurrent = index === entries.length - 1
    const before = comparesWithCurrent ? current : entries[index + 1]!.content
    return {
      key: approvedKeys.get(entry.at) ?? `entry:${entry.at}`,
      at: entry.at,
      source: entry.source,
      restored: entry.restored,
      before: before && changedKeys(before, entry.content).length > 0 ? before : undefined,
      comparesWithCurrent,
      after: entry.content,
      state: index === 0 ? 'current' : 'past',
    }
  })
  if (!waiting || !current)
    return past
  // An approval moves only the fields that the change changed, so the row shows what the recipe becomes.
  const moved = changedKeys(waiting.recipe.base ?? current, waiting.recipe)
  return [{ key: `waiting:${waiting.id}`, at: waiting.updatedAt, source: waiting.recipe.source, before: current, after: { ...current, ...pick(recipeContentOf(waiting.recipe), moved) }, state: 'waiting' }, ...past]
}

/** Reads the history again. A later read replaces the rows, so an earlier one that ends late does nothing. */
let reads = 0
async function read() {
  reads += 1
  const turn = reads
  try {
    await recipesStore.ready()
    const next = await recipesStore.historyOf(recipeId.value)
    if (turn !== reads)
      return
    if (approvingKey && !next.waiting && next.entries[0]) {
      approvedKeys.set(next.entries[0].at, approvingKey)
      approvingKey = undefined
    }
    history.value = next
    now.value = Date.now()
    const live = rowsOf(next)
    // The row of a rejected change stays until it has folded away. The next read drops it.
    const leaving = rows.value.filter(row => row.state === 'waiting' && !row.gone && !live.some(item => item.key === row.key))
    rows.value = [...leaving.map(row => ({ ...row, gone: true })), ...live]
    status.value = 'ready'
  }
  catch (error) {
    if (turn !== reads)
      return
    console.warn('[recipes] Failed to read the history of a recipe:', error)
    status.value = 'failed'
  }
}

/** The records of the recipe and of its waiting change. Every window that changes one of them starts a new read. */
const watched = computed(() => JSON.stringify(recipes.value.filter(recipe => recipe.id === recipeId.value || recipe.replaces === recipeId.value)))
watch(watched, async () => {
  const first = status.value === 'loading'
  await read()
  // "View changes" on the edit page opens this page on the change that waits.
  const waiting = rows.value.find(row => row.state === 'waiting')
  if (first && route.query.open === 'waiting' && waiting)
    opened.value.add(waiting.key)
}, { immediate: true })

/** The rows whose code cannot read what the cards stored, by key. A row takes its answer when it opens. */
const losesStorage = ref(new Set<string>())
async function checkStorage(row: HistoryRow) {
  const stored = recipeStorage.recordOf(recipeId.value, PROFILE_CHAT_SCOPE_ID)
  if (row.state !== 'past' || !stored || row.after.module === history.value.entries[0]?.content.module)
    return
  const declared = await storageOf(row.after.module)
  if (!declared || (declared.version !== stored.version && !declared.migrates))
    losesStorage.value.add(row.key)
}

function toggle(row: HistoryRow) {
  if (opened.value.delete(row.key))
    return
  opened.value.add(row.key)
  void checkStorage(row)
}

/** The edit page keeps its unsaved fields. Restore and Approve wait for them, because a new content under them shows as a conflict. */
const hasDraft = (row: HistoryRow) => recipeDrafts.has(row.state === 'waiting' ? history.value.waiting?.id ?? '' : recipeId.value)
function noteOf(row: HistoryRow) {
  if (hasDraft(row))
    return row.state === 'waiting' ? t('settings.pages.modules.memory-long-term.recipes.approve_unsaved') : t('settings.pages.modules.memory-long-term.recipes.history.restore_unsaved')
  return losesStorage.value.has(row.key) ? t('settings.pages.modules.memory-long-term.recipes.history.storage_lost') : undefined
}

const busy = ref(false)
async function restore(row: HistoryRow) {
  busy.value = true
  try {
    const result = await recipesStore.restore(recipeId.value, row.at)
    if (result === 'name-taken')
      toast.error(t('settings.pages.modules.memory-long-term.recipes.history.restore_name_taken', { name: row.after.name }))
    if (result !== 'restored')
      return
    trackMemoryItemManaged({ item_type: 'recipe', action: 'updated' })
    opened.value.clear()
    await nextTick()
    scrollParentOf(root.value)?.scrollTo({ top: 0, behavior: reducedMotion.value === 'reduce' ? 'auto' : 'smooth' })
  }
  finally {
    busy.value = false
  }
}

async function approve(row: HistoryRow) {
  const waiting = history.value.waiting
  if (!waiting)
    return
  busy.value = true
  approvingKey = row.key
  try {
    if (await approveRecipe(waiting.recipe, recipeContentOf(waiting.recipe)) !== 'accepted')
      approvingKey = undefined
  }
  finally {
    busy.value = false
  }
}

async function reject() {
  if (history.value.waiting)
    await recipesStore.remove(history.value.waiting.id)
}

const timeOf = (at: number) => momentLabel(at, now.value, locale.value)
const fullTimeOf = (at: number) => intlFormat(at, { dateStyle: 'medium', timeStyle: 'short' }, { locale: locale.value })
function sourceOf(row: HistoryRow) {
  switch (row.source) {
    case 'user': return t('settings.pages.modules.memory-long-term.recipes.history.sources.user')
    case 'model': return t('settings.pages.modules.memory-long-term.recipes.history.sources.model')
    case 'imported': return t('settings.pages.modules.memory-long-term.recipes.history.sources.imported')
    case 'device': return t('settings.pages.modules.memory-long-term.recipes.history.sources.device')
    case 'backup': return t('settings.pages.modules.memory-long-term.recipes.history.sources.backup')
    case 'restore': return t('settings.pages.modules.memory-long-term.recipes.history.sources.restore', { time: timeOf(row.restored ?? row.at) })
    default: return undefined
  }
}
const DOT_CLASSES = {
  waiting: 'bg-red-500 dark:bg-red-400',
  current: 'bg-primary-500 dark:bg-primary-400',
  past: 'bg-neutral-300 dark:bg-neutral-600',
}
</script>

<template>
  <div ref="root" :class="['pb-8']">
    <div v-if="status === 'failed'" :class="['flex flex-wrap items-center gap-3', 'rounded-xl px-3 py-2.5', 'bg-neutral-100 dark:bg-neutral-900/60']">
      <p :class="['min-w-0 flex-1', 'text-sm', 'text-neutral-600 dark:text-neutral-300']">
        {{ t('settings.pages.modules.memory-long-term.recipes.history.load_failed') }}
      </p>
      <Button size="sm" icon="i-mingcute:refresh-2-line" :label="t('settings.pages.modules.memory-long-term.recipes.history.retry')" @click="read" />
    </div>
    <p v-else-if="status === 'ready' && !rows.length" :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.modules.memory-long-term.recipes.missing') }}
    </p>
    <ol v-else :class="['m-0 list-none p-0']">
      <!-- The rows of the first read are there at once. A later one grows in. -->
      <TransitionVertical v-for="(row, index) in rows" :key="row.key" :appear="status === 'ready'" :duration="edgeDuration">
        <li v-if="!row.gone" :class="['relative flex gap-3']">
          <div :class="['flex flex-col items-center']" aria-hidden="true">
            <span :class="['mt-3 size-2.5 shrink-0 rounded-full', 'transition-colors duration-250', DOT_CLASSES[row.state]]" />
            <span v-if="index < rows.length - 1" :class="['mt-1 w-px flex-1 -mb-2', 'bg-neutral-200 dark:bg-neutral-700']" />
          </div>
          <div :class="['min-w-0 flex-1 pb-2']">
            <component
              :is="row.before ? 'button' : 'div'"
              :type="row.before ? 'button' : undefined"
              :aria-expanded="row.before ? opened.has(row.key) : undefined"
              :class="[
                'w-full flex items-start gap-3', 'rounded-lg px-2 py-1.5', 'text-left',
                row.before ? 'hover:bg-neutral-100 dark:hover:bg-neutral-900/60' : '',
                'focus-visible:outline-2 focus-visible:outline-primary-400',
              ]"
              @click="row.before && toggle(row)"
            >
              <span :class="['min-w-0 flex flex-1 flex-col gap-1.5']">
                <span :class="['flex flex-wrap items-center gap-2']">
                  <time :datetime="new Date(row.at).toISOString()" :title="fullTimeOf(row.at)" :class="['text-sm font-medium']">{{ timeOf(row.at) }}</time>
                  <span v-if="sourceOf(row)" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ sourceOf(row) }}</span>
                  <span v-if="row.state === 'waiting'" :class="['text-xs font-medium', 'text-red-600 dark:text-red-400']">{{ t('settings.pages.modules.memory-long-term.recipes.history.waiting') }}</span>
                  <span v-else-if="row.state === 'current'" :class="['rounded-full px-2 py-0.5', 'text-xs font-medium', 'bg-primary-100 text-primary-600 dark:bg-primary-900/40 dark:text-primary-400']">{{ t('settings.pages.modules.memory-long-term.recipes.history.current') }}</span>
                </span>
                <span v-if="row.before && !row.comparesWithCurrent" :class="['flex flex-wrap items-center gap-1.5']">
                  <span v-for="key in changedKeys(row.before, row.after)" :key="key" :class="['rounded-md px-1.5 py-0.5', 'text-xs', 'bg-primary-500/10 text-primary-600 dark:text-primary-400']">{{ fieldLabels[key] }}</span>
                </span>
              </span>
              <span v-if="row.before" :class="['i-mingcute:down-line', 'mt-0.5 shrink-0 text-base', 'text-neutral-400 dark:text-neutral-500', 'transition-transform duration-250 motion-reduce:transition-none', opened.has(row.key) ? 'rotate-180' : '']" aria-hidden="true" />
            </component>
            <TransitionVertical :duration="edgeDuration">
              <div v-if="row.before && opened.has(row.key)">
                <div :class="['px-2 pb-3 pt-2']">
                  <p v-if="row.comparesWithCurrent" :class="['pb-2', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
                    {{ t('settings.pages.modules.memory-long-term.recipes.history.compares_with_current') }}
                  </p>
                  <RecipeChanges :before="row.before" :after="row.after" :recipes="recipes" :labelled="row.comparesWithCurrent" />
                  <TransitionVertical :duration="edgeDuration">
                    <div v-if="row.state !== 'current'">
                      <div :class="['flex flex-wrap items-center justify-end gap-x-3 gap-y-2', 'pt-3']">
                        <p v-if="noteOf(row)" :class="['min-w-0 flex-1 basis-48', 'text-xs', hasDraft(row) ? 'text-neutral-500 dark:text-neutral-400' : 'text-red-600 dark:text-red-400']">
                          {{ noteOf(row) }}
                        </p>
                        <div v-if="row.state === 'waiting'" :class="['flex items-center gap-2']">
                          <Button size="sm" icon="i-mingcute:close-line" :label="t('settings.pages.modules.memory-long-term.recipes.reject')" :disabled="busy" @click="reject" />
                          <Button size="sm" variant="primary" icon="i-mingcute:check-line" :label="t('settings.pages.modules.memory-long-term.recipes.approve')" :disabled="busy || hasDraft(row)" @click="approve(row)" />
                        </div>
                        <Button v-else size="sm" icon="i-mingcute:history-anticlockwise-line" :label="t('settings.pages.modules.memory-long-term.recipes.history.restore')" :disabled="busy || hasDraft(row)" @click="restore(row)" />
                      </div>
                    </div>
                  </TransitionVertical>
                </div>
              </div>
            </TransitionVertical>
          </div>
        </li>
      </TransitionVertical>
    </ol>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.history.title
  stageTransition:
    name: slide
</route>
