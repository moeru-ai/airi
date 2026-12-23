<script setup lang="ts">
import type { ChatSource, ImportedExport, ImportedGroup, ProfileCategory, ProfileFact } from '@proj-airi/chat-importers'
import type { MigrationBatch, MigrationProgress } from '@proj-airi/stage-ui/stores/chat-migration'

import { errorMessageFrom } from '@moeru/std'
import { parseProfileReply, profilePromptFor, readExport, UnknownExportError } from '@proj-airi/chat-importers'
import { useProfileFactsReview } from '@proj-airi/stage-ui/composables/profile-facts-review'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { isEmptyPlan, planMigration } from '@proj-airi/stage-ui/libs/chat-migration'
import { ExportFileTooLargeError, openExportFile } from '@proj-airi/stage-ui/libs/chat-migration-file'
import { CHAT_MIGRATION_FLAG } from '@proj-airi/stage-ui/libs/feature-flags'
import { useChatMigrationStore } from '@proj-airi/stage-ui/stores/chat-migration'
import { useFeatureFlagsStore } from '@proj-airi/stage-ui/stores/feature-flags'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { Alert, Button, DoubleCheckButton, FieldCheckbox, FieldInput, FieldSelect, FieldTextArea, GhostButton, Progress } from '@proj-airi/ui'
import { useClipboard, watchDebounced } from '@vueuse/core'
import { intlFormat } from 'date-fns'
import { storeToRefs } from 'pinia'
import { computed, onScopeDispose, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { useRouter } from 'vue-router'

/** The value of the character select that creates a character. A character id is a nanoid, so it never equals this value. */
const NEW_CHARACTER = ':new'

const { t, locale } = useI18n()
const categoryLabels = computed(() => ({
  demographics: t('settings.pages.data.migrate.profile.categories.demographics'),
  interests: t('settings.pages.data.migrate.profile.categories.interests'),
  relationships: t('settings.pages.data.migrate.profile.categories.relationships'),
  events: t('settings.pages.data.migrate.profile.categories.events'),
  instructions: t('settings.pages.data.migrate.profile.categories.instructions'),
  other: t('settings.pages.data.migrate.profile.categories.other'),
}))
const router = useRouter()
const migration = useChatMigrationStore()
const featureFlags = useFeatureFlagsStore()
// A user can open this route by its address, so the page checks the rollout flag itself.
const enabled = computed(() => featureFlags.isEnabled(CHAT_MIGRATION_FLAG.key))
const { cards } = storeToRefs(useAiriCardStore())
const { copy, copied } = useClipboard({ legacy: true })
const analytics = useAnalytics()
const factsReview = useProfileFactsReview()

/** The product names of the sources. They are the same in every language. */
const sourceNames: Record<ChatSource, string> = {
  chatgpt: 'ChatGPT',
  claude: 'Claude',
  deepseek: 'DeepSeek',
  grok: 'Grok',
  sillytavern: 'SillyTavern',
}

const fileInput = useTemplateRef<HTMLInputElement>('fileInput')
const fileName = shallowRef('')
const fileState = shallowRef<'idle' | 'reading' | 'ready'>('idle')
const fileError = shallowRef('')
const exported = shallowRef<ImportedExport>()

const reply = shallowRef('')
const removedFacts = ref(new Set<string>())
const includeExportMemory = shallowRef(true)
const characterGroupIds = ref(new Set<string>())

const targetId = shallowRef(NEW_CHARACTER)
const newName = shallowRef('')

const progress = shallowRef<MigrationProgress>()
/** The result of the last action. `memoriesOf` names the import whose memories the result offers to show. */
const result = shallowRef<{ tone: 'success' | 'danger', text: string, memoriesOf?: string }>()

const profilePrompt = computed(() => profilePromptFor(locale.value))
/** The reply as the reader splits it, line by line, without a model. */
const splitProfile = computed(() => parseProfileReply(reply.value))
/**
 * The facts after the chat model checked the split. `of` is the reply that the model read, so the facts of an older
 * text never show for the current one.
 */
const reviewed = shallowRef<{ of: string, facts: ProfileFact[], changed: number }>()
const reviewState = shallowRef<'idle' | 'running' | 'failed'>('idle')
/** The owner can go back to the plain split of the current reply, when the model changed a fact wrongly. */
const usesSplit = shallowRef(false)
const hasReview = computed(() => reviewed.value?.of === reply.value && reviewed.value.changed > 0)
const profile = computed(() => hasReview.value && !usesSplit.value
  ? { ...splitProfile.value, facts: reviewed.value!.facts }
  : splitProfile.value)
const facts = computed(() => profile.value.facts.filter(fact => !removedFacts.value.has(fact.text)))
/** The order of the prompt. A reply without headings gives only `other`. */
const categories: ProfileCategory[] = ['demographics', 'interests', 'relationships', 'events', 'instructions', 'other']
/** A reply can hold some hundred facts. A category shows this many until the owner opens it. */
const collapsedFactCount = 4
const openCategories = ref(new Set<ProfileCategory>())
const factGroups = computed(() => categories
  .map((category) => {
    const all = facts.value.filter(fact => fact.category === category)
    const open = openCategories.value.has(category) || all.length <= collapsedFactCount
    return { category, count: all.length, open, facts: open ? all : all.slice(0, collapsedFactCount) }
  })
  .filter(group => group.count > 0))
const messageCount = computed(() => exported.value?.chats.reduce((count, chat) => count + chat.messages.length, 0) ?? 0)
const hasExportMemory = computed(() => Boolean(exported.value?.memory || exported.value?.groups.some(group => group.memory)))

/** A group shows only when it can become a character: it has chats, or the export gives it a name. */
const groups = computed(() => {
  let unnamed = 0
  return (exported.value?.groups ?? []).map((group) => {
    const chats = exported.value?.chats.filter(chat => chat.groupId === group.id).length ?? 0
    return { group, chats, name: group.name || unnamedGroupName(group, ++unnamed) }
  }).filter(item => item.chats > 0 || item.group.name)
})

const characterOptions = computed(() => [
  { label: t('settings.pages.data.migrate.character.new'), value: NEW_CHARACTER, icon: 'i-solar:add-circle-linear' },
  ...[...cards.value].map(([id, card]) => ({ label: card.name || id, value: id })),
])

const plan = computed(() => planMigration({
  export: exported.value,
  target: targetId.value === NEW_CHARACTER
    ? { kind: 'new', name: newName.value }
    : { kind: 'existing', characterId: targetId.value },
  characterGroupIds: [...characterGroupIds.value],
  persona: profile.value.persona,
  facts: facts.value,
  includeExportMemory: includeExportMemory.value,
  labels: {
    unnamedGroup: unnamedGroupName,
    exportMemory: (part) => {
      const source = exported.value ? sourceNames[exported.value.source] : ''
      return part ? t('settings.pages.data.migrate.profile.memory-label-part', { source, part }) : t('settings.pages.data.migrate.profile.memory-label', { source })
    },
  },
}))

const needsNewName = computed(() => plan.value.characters.some(character => character.key === 'main'))
// The import waits for the model, so it never stores the facts that the model is about to repair.
const canImport = computed(() => !progress.value && reviewState.value !== 'running' && !isEmptyPlan(plan.value) && (!needsNewName.value || newName.value.trim().length > 0))
const progressPercentage = computed(() => progress.value?.total ? Math.round(progress.value.done / progress.value.total * 100) : 0)

function unnamedGroupName(group: ImportedGroup, index: number) {
  return group.kind === 'gpt' ? t('settings.pages.data.migrate.groups.unnamed-gpt', { index }) : t('settings.pages.data.migrate.groups.unnamed-project', { index })
}

// The source suggests the name of the new character, until the owner writes a name. The export gives the source.
// Without an export, the last line of the pasted reply gives it.
const suggestedName = computed(() => exported.value ? sourceNames[exported.value.source] : profile.value.source ?? '')
watch(suggestedName, (next, previous) => {
  if (next && (!newName.value.trim() || newName.value === previous))
    newName.value = next
})

watch(exported, (next) => {
  // The project of a Claude export has a name and instructions, so it becomes a character by default.
  characterGroupIds.value = new Set(next?.groups.filter(group => group.name && group.instructions).map(group => group.id))
})

/** A model that gives no answer must not block the import. Each request of some dozen facts takes seconds. */
const reviewTimeoutMs = 120_000
let reviewAbort: AbortController | undefined

function stopReview() {
  reviewAbort?.abort()
  reviewAbort = undefined
  reviewState.value = 'idle'
}
onScopeDispose(stopReview)

// A removed fact is known by its text, so it stays removed when the model changes other facts, and when the owner
// shows the list with or without the repairs. Only a new reply clears the removals.
watch(reply, () => {
  stopReview()
  usesSplit.value = false
  removedFacts.value.clear()
  openCategories.value.clear()
})

// The owner pastes the reply in one step, but can also edit it. The model reads the text after the edits pause.
watchDebounced(reply, async (text) => {
  const split = splitProfile.value.facts
  if (!split.length || !factsReview.available() || reviewed.value?.of === text)
    return

  const abort = new AbortController()
  reviewAbort = abort
  reviewState.value = 'running'
  try {
    const result = await factsReview.review(split, AbortSignal.any([abort.signal, AbortSignal.timeout(reviewTimeoutMs)]))
    // A newer text, or the owner, stopped this review. Its facts belong to an old text.
    if (reviewAbort !== abort)
      return
    reviewed.value = { of: text, ...result }
    reviewState.value = 'idle'
  }
  catch (error) {
    if (reviewAbort !== abort)
      return
    reviewState.value = 'failed'
    console.warn('[chat-migration] The model did not check the facts:', errorMessageFrom(error))
  }
  finally {
    if (reviewAbort === abort)
      reviewAbort = undefined
  }
}, { debounce: 800 })

async function selectFile(event: Event) {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file)
    return

  fileState.value = 'reading'
  fileError.value = ''
  result.value = undefined
  try {
    exported.value = await readExport(await openExportFile(file))
    fileName.value = file.name
    fileState.value = 'ready'
  }
  catch (error) {
    exported.value = undefined
    fileName.value = ''
    fileState.value = 'idle'
    if (error instanceof UnknownExportError) {
      fileError.value = t('settings.pages.data.migrate.chats.errors.unknown')
      analytics.trackChatMigrationFailed({ stage: 'file', error_code: 'unknown_export' })
    }
    else if (error instanceof ExportFileTooLargeError) {
      fileError.value = t('settings.pages.data.migrate.chats.errors.too-large')
      analytics.trackChatMigrationFailed({ stage: 'file', error_code: 'file_too_large' })
    }
    else {
      fileError.value = t('settings.pages.data.migrate.chats.errors.read')
      analytics.trackChatMigrationFailed({ stage: 'file', error_code: 'file_read_failed' })
    }
    console.warn('[chat-migration] Failed to read the export file:', errorMessageFrom(error))
  }
}

function removeFacts(category: ProfileCategory) {
  for (const fact of facts.value) {
    if (fact.category === category)
      removedFacts.value.add(fact.text)
  }
}

function toggleGroup(id: string, selected: boolean) {
  if (selected)
    characterGroupIds.value.add(id)
  else
    characterGroupIds.value.delete(id)
}

async function runImport() {
  const current = plan.value
  const source = exported.value?.source ?? 'paste'
  result.value = undefined
  progress.value = { done: 0, total: current.chats.length }
  try {
    const batch = await migration.run(
      current,
      {
        source,
        ...(!exported.value && profile.value.source ? { sourceName: profile.value.source } : {}),
        ...(fileName.value ? { fileName: fileName.value } : {}),
      },
      next => progress.value = next,
    )
    result.value = {
      tone: 'success',
      text: t('settings.pages.data.migrate.result.done', { chats: current.chats.length, memories: batch.memoryIds.length, characters: batch.characterIds.length }),
      ...(batch.memoryIds.length ? { memoriesOf: batch.id } : {}),
    }
    analytics.trackChatMigrationCompleted({
      source,
      chat_count: current.chats.length,
      memory_count: batch.memoryIds.length,
      character_count: batch.characterIds.length,
    })
    exported.value = undefined
    fileName.value = ''
    fileState.value = 'idle'
    reply.value = ''
  }
  catch (error) {
    result.value = { tone: 'danger', text: t('settings.pages.data.migrate.result.failed') }
    analytics.trackChatMigrationFailed({ stage: 'import', error_code: 'import_failed', source })
    console.error('[chat-migration] The import failed:', errorMessageFrom(error))
  }
  finally {
    progress.value = undefined
  }
}

function copyPrompt() {
  void copy(profilePrompt.value)
  analytics.trackChatMigrationPromptCopied()
}

async function removeBatch(batch: MigrationBatch) {
  try {
    await migration.remove(batch.id)
    result.value = { tone: 'success', text: t('settings.pages.data.migrate.batches.deleted') }
    analytics.trackChatMigrationDeleted({ source: batch.source })
  }
  catch (error) {
    result.value = { tone: 'danger', text: t('settings.pages.data.status.action_error') }
    console.error('[chat-migration] Failed to delete the import:', errorMessageFrom(error))
  }
}

/** The address of the memory list, with only the entries of one import. */
function memoriesRoute(batchId: string) {
  return { path: '/settings/modules/memory-long-term-memories', query: { import: batchId } }
}

/** The names of the characters that hold the chats of an import. */
function chatCharacterNames(batchId: string) {
  return (migration.chatCharacterIds[batchId] ?? []).map(id => cards.value.get(id)?.name || id).join(', ')
}

function batchTitle(batch: MigrationBatch) {
  const source = batch.source === 'paste' ? batch.sourceName ?? t('settings.pages.data.migrate.batches.pasted') : sourceNames[batch.source]
  const time = intlFormat(batch.importedAt, { dateStyle: 'medium', timeStyle: 'short' }, { locale: locale.value })
  return [source, batch.fileName, time].filter(Boolean).join(' · ')
}
</script>

<template>
  <Alert v-if="!enabled" tone="info">
    {{ t('settings.pages.data.migrate.unavailable') }}
  </Alert>
  <div v-else :class="['flex flex-col', 'gap-4 pb-4']">
    <p :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
      {{ t('settings.pages.data.migrate.description') }}
    </p>

    <section :class="['flex flex-col', 'gap-3', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']">
      <div :class="['flex flex-col', 'gap-1']">
        <h2 :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
          <span :class="['i-solar:chat-round-dots-bold-duotone', 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
          {{ t('settings.pages.data.migrate.chats.title') }}
        </h2>
        <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.chats.description') }}
        </p>
      </div>

      <div :class="['flex flex-wrap items-center', 'gap-3']">
        <Button :loading="fileState === 'reading'" :disabled="Boolean(progress)" @click="fileInput?.click()">
          {{ fileState === 'ready' ? t('settings.pages.data.migrate.chats.replace') : t('settings.pages.data.migrate.chats.choose') }}
        </Button>
        <span v-if="fileState === 'reading'" :class="['text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.chats.reading') }}
        </span>
        <span v-else-if="fileName" :class="['min-w-0', 'truncate', 'text-sm', 'text-neutral-500 dark:text-neutral-400']">
          {{ fileName }}
        </span>
      </div>
      <input ref="fileInput" type="file" accept=".zip,.json,.jsonl,application/zip,application/json" :class="['hidden']" @change="selectFile">

      <Alert v-if="fileError" tone="danger">
        {{ fileError }}
      </Alert>

      <div v-if="exported" :class="['flex flex-col', 'gap-1', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2.5']">
        <span :class="['text-sm font-medium']">
          {{ t('settings.pages.data.migrate.chats.summary', { source: sourceNames[exported.source], chats: exported.chats.length, messages: messageCount }) }}
        </span>
        <span v-if="exported.emptyChats > 0" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.chats.empty', { count: exported.emptyChats }) }}
        </span>
      </div>

      <div v-if="groups.length" :class="['flex flex-col', 'gap-2']">
        <div :class="['flex flex-col', 'gap-1']">
          <h3 :class="['text-sm font-medium']">
            {{ t('settings.pages.data.migrate.groups.title') }}
          </h3>
          <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.data.migrate.groups.description') }}
            <template v-if="exported?.source === 'claude'">
              {{ t('settings.pages.data.migrate.groups.claude-note') }}
            </template>
          </p>
        </div>
        <div
          v-for="item in groups"
          :key="item.group.id"
          :class="['rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2.5']"
        >
          <FieldCheckbox
            :model-value="characterGroupIds.has(item.group.id)"
            :label="item.name"
            :description="item.chats > 0 ? t('settings.pages.data.migrate.groups.chats', { count: item.chats }) : undefined"
            @update:model-value="toggleGroup(item.group.id, $event)"
          />
        </div>
      </div>
    </section>

    <section :class="['flex flex-col', 'gap-3', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']">
      <div :class="['flex flex-col', 'gap-1']">
        <h2 :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
          <span :class="['i-solar:leaf-bold-duotone', 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
          {{ t('settings.pages.data.migrate.profile.title') }}
        </h2>
        <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.profile.description') }}
        </p>
      </div>

      <div :class="['flex flex-col', 'gap-2', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'p-3']">
        <pre :class="['max-h-40 overflow-y-auto', 'whitespace-pre-wrap break-words', 'font-mono text-xs', 'text-neutral-600 dark:text-neutral-300']">{{ profilePrompt }}</pre>
        <div>
          <Button size="sm" :icon="copied ? 'i-solar:check-circle-linear' : 'i-solar:copy-linear'" @click="copyPrompt">
            {{ copied ? t('settings.pages.data.migrate.profile.copied') : t('settings.pages.data.migrate.profile.copy') }}
          </Button>
        </div>
      </div>

      <FieldTextArea
        v-model="reply"
        :label="t('settings.pages.data.migrate.profile.reply')"
        :placeholder="t('settings.pages.data.migrate.profile.reply-placeholder')"
        :required="false"
        :rows="5"
        textarea-class="max-h-48 overflow-y-auto !text-wrap"
      />

      <div v-if="splitProfile.facts.length" :class="['flex flex-col', 'gap-2']">
        <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.profile.facts', { count: facts.length }) }}
        </span>
        <div
          v-if="reviewState !== 'idle' || hasReview"
          role="status"
          :class="['flex flex-wrap items-center', 'gap-x-2 gap-y-1', 'text-xs', 'text-neutral-500 dark:text-neutral-400']"
        >
          <template v-if="reviewState === 'running'">
            <span :class="['i-svg-spinners:90-ring-with-bg', 'shrink-0', 'text-sm', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
            <span>{{ t('settings.pages.data.migrate.profile.review.running') }}</span>
            <GhostButton size="sm" @click="stopReview">
              {{ t('settings.pages.data.migrate.profile.review.skip') }}
            </GhostButton>
          </template>
          <span v-else-if="reviewState === 'failed'">{{ t('settings.pages.data.migrate.profile.review.failed') }}</span>
          <template v-else>
            <span>{{ usesSplit ? t('settings.pages.data.migrate.profile.review.split') : t('settings.pages.data.migrate.profile.review.done', { count: reviewed?.changed }) }}</span>
            <GhostButton size="sm" @click="usesSplit = !usesSplit">
              {{ usesSplit ? t('settings.pages.data.migrate.profile.review.use-review') : t('settings.pages.data.migrate.profile.review.use-split') }}
            </GhostButton>
          </template>
        </div>
        <div v-for="group in factGroups" :key="group.category" :class="['flex flex-col', 'gap-2']">
          <div :class="['flex items-center', 'gap-2']">
            <h3 :class="['min-w-0 flex-1', 'flex items-baseline', 'gap-2', 'text-sm font-medium']">
              {{ categoryLabels[group.category] }}
              <span :class="['text-xs font-normal', 'text-neutral-400 dark:text-neutral-500']">{{ group.count }}</span>
            </h3>
            <GhostButton size="sm" @click="removeFacts(group.category)">
              {{ t('settings.pages.data.migrate.profile.remove-category') }}
            </GhostButton>
          </div>
          <ul :class="['flex flex-col', 'gap-2']">
            <li
              v-for="fact in group.facts"
              :key="fact.text"
              :class="['flex items-start', 'gap-3', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2']"
            >
              <div :class="['min-w-0 flex-1', 'flex flex-col', 'gap-0.5']">
                <p :class="['text-sm', 'whitespace-pre-wrap break-words']">
                  {{ fact.text }}
                </p>
                <p v-if="fact.evidence" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400', 'whitespace-pre-wrap break-words']">
                  {{ fact.evidence }}
                </p>
              </div>
              <GhostButton
                size="sm"
                icon="i-solar:trash-bin-minimalistic-linear"
                :aria-label="t('settings.pages.data.migrate.profile.remove-fact', { fact: fact.text })"
                :title="t('settings.pages.data.migrate.profile.remove-fact', { fact: fact.text })"
                @click="removedFacts.add(fact.text)"
              />
            </li>
          </ul>
          <div v-if="!group.open">
            <GhostButton size="sm" icon="i-solar:alt-arrow-down-linear" @click="openCategories.add(group.category)">
              {{ t('settings.pages.data.migrate.profile.show-all', { count: group.count }) }}
            </GhostButton>
          </div>
        </div>
      </div>

      <div v-if="profile.persona && needsNewName" :class="['flex flex-col', 'gap-1', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2.5']">
        <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.profile.persona') }}
        </span>
        <p :class="['text-sm', 'whitespace-pre-wrap break-words']">
          {{ profile.persona }}
        </p>
      </div>

      <FieldCheckbox
        v-if="hasExportMemory"
        v-model="includeExportMemory"
        :label="t('settings.pages.data.migrate.profile.export-memory')"
        :description="t('settings.pages.data.migrate.profile.export-memory-description')"
      />
    </section>

    <section :class="['flex flex-col', 'gap-3', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']">
      <div :class="['flex flex-col', 'gap-1']">
        <h2 :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
          <span :class="['i-solar:user-rounded-bold-duotone', 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
          {{ t('settings.pages.data.migrate.character.title') }}
        </h2>
        <p :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.character.description') }}
        </p>
      </div>
      <FieldSelect
        v-model="targetId"
        :label="t('settings.pages.data.migrate.character.select')"
        :options="characterOptions"
      />
      <FieldInput
        v-if="targetId === NEW_CHARACTER"
        v-model="newName"
        :label="t('settings.pages.data.migrate.character.name')"
        :required="needsNewName"
      />
    </section>

    <div :class="['flex flex-col', 'gap-2']">
      <div>
        <Button color="primary" variant="primary" :disabled="!canImport" :loading="Boolean(progress)" @click="runImport">
          {{ t('settings.pages.data.migrate.actions.import') }}
        </Button>
      </div>
      <template v-if="progress && progress.total > 0">
        <Progress :progress="progressPercentage" />
        <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
          {{ t('settings.pages.data.migrate.actions.progress', { done: progress.done, total: progress.total }) }}
        </span>
      </template>
      <Alert v-if="result" :tone="result.tone" live="polite">
        {{ result.text }}
        <template v-if="result.memoriesOf" #actions>
          <Button size="sm" @click="router.push(memoriesRoute(result.memoriesOf))">
            {{ t('settings.pages.data.migrate.batches.view-memories') }}
          </Button>
        </template>
      </Alert>
    </div>

    <section :class="['flex flex-col', 'gap-2', 'rounded-xl', 'bg-neutral-50 dark:bg-neutral-800/60', 'p-4']">
      <h2 :class="['flex items-center', 'gap-2', 'text-sm font-medium']">
        <span :class="['i-solar:history-bold-duotone', 'text-lg', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
        {{ t('settings.pages.data.migrate.batches.title') }}
      </h2>
      <ul v-if="migration.batches.length" :class="['flex flex-col', 'gap-2']">
        <li
          v-for="batch in migration.batches"
          :key="batch.id"
          :class="['flex flex-wrap items-center', 'gap-3', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2.5']"
        >
          <div :class="['min-w-0 flex-1', 'flex flex-col', 'gap-0.5']">
            <span :class="['text-sm font-medium', 'break-words']">{{ batchTitle(batch) }}</span>
            <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.data.migrate.batches.summary', { chats: migration.sessionCounts[batch.id] ?? 0, memories: batch.memoryIds.length, characters: batch.characterIds.length }) }}
            </span>
            <span v-if="chatCharacterNames(batch.id)" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
              {{ t('settings.pages.data.migrate.batches.chats-with', { names: chatCharacterNames(batch.id) }) }}
            </span>
          </div>
          <Button v-if="batch.memoryIds.length" size="sm" @click="router.push(memoriesRoute(batch.id))">
            {{ t('settings.pages.data.migrate.batches.view-memories') }}
          </Button>
          <DoubleCheckButton size="sm" :disabled="Boolean(progress)" @confirm="removeBatch(batch)">
            {{ t('settings.pages.data.migrate.batches.delete') }}
            <template #confirm>
              {{ t('settings.pages.data.confirmations.yes') }}
            </template>
            <template #cancel>
              {{ t('settings.pages.card.cancel') }}
            </template>
          </DoubleCheckButton>
        </li>
      </ul>
      <p v-else :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.data.migrate.batches.empty') }}
      </p>
    </section>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.data.migrate.title
  subtitleKey: settings.pages.data.title
  stageTransition:
    name: slide
</route>
