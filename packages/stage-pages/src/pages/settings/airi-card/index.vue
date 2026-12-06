<script setup lang="ts">
import type { TrashItem } from '@proj-airi/stage-ui/types/trash'

import { SettingsSearchField } from '@proj-airi/stage-ui/components'
import { NoCharacterState } from '@proj-airi/stage-ui/components/scenarios/characters'
import { CHAT_MIGRATION_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { TRASH_RETENTION_DAYS, trashDaysLeft } from '@proj-airi/stage-ui/libs/trash-retention'
import { getAiriCardEditorModuleSettings } from '@proj-airi/stage-ui/services/airi-card-editor'
import { AiriCardPackageError, importAiriCardPackage } from '@proj-airi/stage-ui/services/airi-card-import-export'
import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useDisplayModelsStore } from '@proj-airi/stage-ui/stores/display-models'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useTrashStore } from '@proj-airi/stage-ui/stores/trash'
import { Alert, Button } from '@proj-airi/ui'
import { ComboboxSelect } from '@proj-airi/ui/components/form'
import { storeToRefs } from 'pinia'
import { computed, onMounted, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRoute, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'

import CardListItem from './components/card-list-item.vue'
import WakeWordConflictAlert from './components/wake-word-conflict-alert.vue'

import { formatRelativeTime } from './composables/relative-time'

const { t, locale } = useI18n()
const cardStore = useAiriCardStore()
const displayModelsStore = useDisplayModelsStore()
const { addCard } = cardStore
const { cards, activeCardId, cardSyncStates, cloudSyncEnabled } = storeToRefs(cardStore)
const { isAuthenticated } = storeToRefs(useAuthStore())

const route = useRoute()
const router = useRouter()
// The import from another AI app can create a character, so this page offers it while its rollout flag is on.
const featureFlags = useFeatureFlagsStore()
const migrationEnabled = computed(() => featureFlags.isEnabled(CHAT_MIGRATION_FLAG.key))

const searchQuery = shallowRef('')
const sortOption = shallowRef<'nameAsc' | 'nameDesc' | 'recent'>('nameAsc')
const inputFiles = shallowRef<File[]>([])
const uploadInput = useTemplateRef<HTMLInputElement>('uploadInput')

function handleUploadChange(event: Event) {
  const input = event.target as HTMLInputElement
  inputFiles.value = Array.from(input.files ?? [])
  input.value = ''
}

const dragDepth = shallowRef(0)
const isDraggingFile = computed(() => dragDepth.value > 0)

function isFileDrag(event: DragEvent) {
  return event.dataTransfer?.types.includes('Files') ?? false
}

function handleDragEnter(event: DragEvent) {
  if (!isFileDrag(event))
    return
  event.preventDefault()
  dragDepth.value += 1
}

function handleDragOver(event: DragEvent) {
  if (isFileDrag(event))
    event.preventDefault()
}

function handleDragLeave(event: DragEvent) {
  if (!isFileDrag(event))
    return
  dragDepth.value = Math.max(0, dragDepth.value - 1)
}

function handleDrop(event: DragEvent) {
  if (!isFileDrag(event))
    return
  event.preventDefault()
  dragDepth.value = 0
  inputFiles.value = Array.from(event.dataTransfer?.files ?? [])
}

interface CardItem {
  id: string
  name: string
  description?: string
  version: string
  displayModelId?: string
}

watch(inputFiles, async (newFiles) => {
  const file = newFiles[0]
  if (!file)
    return

  try {
    await addCard(await importAiriCardPackage({ file, displayModelsStore }), 'import')
    toast(t('settings.pages.card.imported'))
  }
  catch (error) {
    console.error('Error processing card package:', error)
    toast(t(error instanceof AiriCardPackageError && error.code === 'missing-file'
      ? 'settings.pages.card.import_missing_file'
      : 'settings.pages.card.import_invalid_file'))
  }
  finally {
    inputFiles.value = []
  }
})

const cardsArray = computed<CardItem[]>(() =>
  Array.from(cards.value.entries()).map(([id, card]) => ({
    id,
    name: card.name,
    description: card.description,
    version: card.version,
    displayModelId: getAiriCardEditorModuleSettings(card).displayModelId || undefined,
  })),
)

const filteredCards = computed<CardItem[]>(() => {
  const query = searchQuery.value.trim().toLocaleLowerCase(locale.value)
  if (!query)
    return cardsArray.value

  return cardsArray.value.filter(item =>
    item.name.toLocaleLowerCase(locale.value).includes(query)
    || item.description?.toLocaleLowerCase(locale.value).includes(query),
  )
})

const sortedFilteredCards = computed<CardItem[]>(() => {
  const sorted = [...filteredCards.value]

  if (sortOption.value === 'nameAsc')
    return sorted.sort((a, b) => a.name.localeCompare(b.name))

  if (sortOption.value === 'nameDesc')
    return sorted.sort((a, b) => b.name.localeCompare(a.name))

  // The persisted Map retains insertion order. Random IDs cannot represent creation time.
  return sorted.reverse()
})

function handleCardCreation() {
  void router.push('/settings/airi-card/new')
}

watch(activeCardId, (cardId, previousCardId) => {
  if (!previousCardId || cardId === previousCardId)
    return

  const activeCard = cards.value.get(cardId)
  if (activeCard)
    toast(t('settings.pages.card.activation_notice', { name: activeCard.name }))
})

watch(() => [route.query.cardId, route.query.tab], ([cardId, tab]) => {
  if (typeof cardId !== 'string' || !cards.value.has(cardId))
    return

  const section = typeof tab === 'string' ? tab : ''
  const edit = ['identity', 'behavior', 'modules', 'artistry', 'settings'].includes(section)
  void router.replace({
    path: `/settings/airi-card/${encodeURIComponent(cardId)}${edit ? '/edit' : ''}`,
    query: edit ? { section } : { tab: section },
  })
}, { immediate: true })

const trashStore = useTrashStore()
const deletedCharacters = computed(() => trashStore.items.filter((item): item is TrashItem<'character'> => item.kind === 'character'))
// A character deleted on its detail page goes to the recycle bin while this page is closed, so read it again on open.
onMounted(() => {
  void trashStore.load().catch(error => console.error('Error loading recently deleted characters:', error))
})

function formatDeletedRelative(deletedAt: number) {
  return formatRelativeTime(deletedAt, locale.value)
}

const showDeletedPanel = shallowRef(false)
const isLoadingDeleted = shallowRef(false)
const deletedLoadFailed = shallowRef(false)
const restoringDeletedId = shallowRef<string | null>(null)

async function loadDeletedCards() {
  isLoadingDeleted.value = true
  deletedLoadFailed.value = false
  try {
    await trashStore.purgeExpired()
    await trashStore.load()
  }
  catch (error) {
    console.error('Error loading recently deleted characters:', error)
    deletedLoadFailed.value = true
  }
  finally {
    isLoadingDeleted.value = false
  }
}

async function toggleDeletedPanel() {
  showDeletedPanel.value = !showDeletedPanel.value
  if (showDeletedPanel.value)
    await loadDeletedCards()
}

async function handleRestoreDeletedCard(item: TrashItem<'character'>) {
  restoringDeletedId.value = item.itemId
  try {
    const restored = await trashStore.restore(item)
    toast(t(restored ? 'settings.pages.card.sync.deleted.restore_success' : 'settings.pages.card.sync.deleted.restore_failed', { name: item.name }))
  }
  catch (error) {
    console.error('Error restoring a deleted character:', error)
    toast(t('settings.pages.card.sync.deleted.restore_failed', { name: item.name }))
  }
  finally {
    restoringDeletedId.value = null
  }
}
</script>

<template>
  <div :class="['flex flex-col gap-6 rounded-xl p-4 sm:p-6']">
    <WakeWordConflictAlert />

    <p
      v-if="isAuthenticated && cloudSyncEnabled"
      :class="[
        'flex items-center gap-2 rounded-xl px-4 py-3 text-sm',
        'border border-primary-200/60 dark:border-primary-800/40',
        'bg-primary-50/50 dark:bg-primary-950/30',
        'text-neutral-600 dark:text-neutral-300',
      ]"
    >
      <span :class="['i-solar:cloud-check-outline shrink-0', 'text-primary-500 dark:text-primary-400']" />
      {{ t('settings.pages.card.sync.notice') }}
    </p>

    <div :class="['flex flex-wrap items-center gap-3']">
      <SettingsSearchField
        v-model="searchQuery"
        :placeholder="t('settings.pages.card.search')"
        size="md"
        :class="['w-full flex-1 sm:max-w-xs']"
      />
      <div :class="['w-full shrink-0 sm:w-40']">
        <ComboboxSelect
          v-model="sortOption"
          :options="[
            { value: 'nameAsc', label: t('settings.pages.card.name_asc') },
            { value: 'nameDesc', label: t('settings.pages.card.name_desc') },
            { value: 'recent', label: t('settings.pages.card.recent') },
          ]"
          :placeholder="t('settings.pages.card.sort_by')"
          :aria-label="t('settings.pages.card.sort_by')"
          :class="['w-full']"
        />
      </div>
      <div :class="['ms-auto flex flex-wrap justify-end gap-2 max-sm:w-full']">
        <Button
          icon="i-solar:upload-square-line-duotone"
          :label="t('settings.pages.card.upload')"
          @click="uploadInput?.click()"
        />
        <Button
          v-if="migrationEnabled"
          icon="i-solar:import-line-duotone"
          :label="t('settings.pages.data.sections.chats.migrate')"
          @click="router.push('/settings/data/migrate')"
        />
        <Button
          variant="primary"
          color="primary"
          icon="i-solar:add-square-line-duotone"
          :label="t('settings.pages.card.create_card')"
          @click="handleCardCreation"
        />
      </div>
      <input
        ref="uploadInput"
        type="file"
        accept=".zip"
        :class="['hidden']"
        @change="handleUploadChange"
      >
    </div>

    <div
      :class="['relative']"
      @dragenter="handleDragEnter"
      @dragover="handleDragOver"
      @dragleave="handleDragLeave"
      @drop="handleDrop"
    >
      <div :class="['grid grid-cols-2 gap-x-4 gap-y-7 sm:grid-cols-3 md:grid-cols-4 xl:grid-cols-5']">
        <CardListItem
          v-for="item in sortedFilteredCards"
          :id="item.id"
          :key="item.id"
          :name="item.name"
          :is-active="item.id === activeCardId"
          :version="item.version"
          :model-id="item.displayModelId"
          :sync-state="cardSyncStates[item.id]"
        />

        <NoCharacterState
          v-if="cards.size === 0"
          :show-manage="false"
          :class="['col-span-full rounded-xl', 'bg-neutral-50 dark:bg-neutral-900']"
        />

        <Alert v-if="searchQuery && sortedFilteredCards.length === 0" tone="warning" :title="t('settings.pages.card.no_results')" :class="['col-span-full']">
          {{ t('settings.pages.card.try_different_search') }}
        </Alert>
      </div>

      <div
        v-if="isDraggingFile"
        :class="[
          'pointer-events-none absolute inset-0 z-10',
          'flex flex-col items-center justify-center gap-2 rounded-xl',
          'border-2 border-dashed border-primary-400 dark:border-primary-500',
          'bg-primary-500/10 dark:bg-primary-400/10',
        ]"
      >
        <div :class="['i-solar:upload-minimalistic-bold text-4xl text-primary-500 dark:text-primary-400']" />
        <p :class="['text-sm font-medium text-primary-600 dark:text-primary-300']">
          {{ t('settings.pages.card.drop_here') }}
        </p>
      </div>
    </div>

    <section v-if="deletedCharacters.length > 0" :class="['flex flex-col gap-2']">
      <button
        type="button"
        :class="[
          'flex items-center gap-1 self-start text-sm',
          'text-neutral-500 dark:text-neutral-400',
          'hover:text-neutral-700 dark:hover:text-neutral-200',
        ]"
        :aria-expanded="showDeletedPanel"
        @click="toggleDeletedPanel"
      >
        <span class="i-solar:trash-bin-minimalistic-linear" />
        {{ t('settings.pages.card.sync.deleted.title') }}
        <span :class="['text-xs']">{{ deletedCharacters.length }}</span>
        <span :class="showDeletedPanel ? 'i-solar:alt-arrow-up-linear' : 'i-solar:alt-arrow-down-linear'" />
      </button>

      <div
        v-if="showDeletedPanel"
        :class="[
          'flex flex-col gap-2 rounded-lg p-3',
          'bg-neutral-50 dark:bg-neutral-900',
          'border border-neutral-200/50 dark:border-neutral-700/30',
        ]"
      >
        <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.card.sync.deleted.description', { days: TRASH_RETENTION_DAYS }) }}
        </p>
        <div v-if="isLoadingDeleted" :class="['py-4 text-center text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.card.sync.deleted.loading') }}
        </div>
        <div v-else-if="deletedLoadFailed" :class="['py-4 text-center text-sm', 'text-red-500 dark:text-red-400']">
          {{ t('settings.pages.card.sync.deleted.load_failed') }}
        </div>
        <div v-else-if="deletedCharacters.length === 0" :class="['py-4 text-center text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.card.sync.deleted.empty') }}
        </div>
        <div
          v-for="item in deletedCharacters"
          :key="item.itemId"
          :class="[
            'flex flex-row items-center justify-between gap-3 rounded-lg p-3',
            'bg-white dark:bg-neutral-800',
            'border border-neutral-200/50 dark:border-neutral-700/30',
          ]"
        >
          <div :class="['flex min-w-0 flex-col gap-0.5']">
            <span :class="['truncate text-sm font-medium']">{{ item.name || item.itemId }}</span>
            <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']" :title="new Date(item.deletedAt).toLocaleString(locale)">
              {{ t('settings.pages.card.sync.deleted.deleted_when', { when: formatDeletedRelative(item.deletedAt) }) }}
              ·
              {{ t('settings.pages.card.sync.deleted.days_left', { days: trashDaysLeft(item) }) }}
            </span>
          </div>
          <Button
            size="sm"
            :class="['shrink-0']"
            icon="i-solar:restart-line-duotone"
            :label="t('settings.pages.card.sync.deleted.restore')"
            :disabled="restoringDeletedId === item.itemId"
            @click="handleRestoreDeletedCard(item)"
          />
        </div>
      </div>
    </section>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.card.title
  subtitleKey: settings.title
  descriptionKey: settings.pages.card.description
  icon: i-solar:emoji-funny-square-bold-duotone
  settingsEntry: true
  order: 1
  stageTransition:
    name: slide
</route>
