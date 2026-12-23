<script setup lang="ts">
import type { MemoryErasureItem, MemoryErasurePreview, MemoryRange } from '../../../types/memory'

import { Alert, FieldCheckbox, GhostButton, Skeleton, Textarea } from '@proj-airi/ui'
import { computed, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { reviewSelection, selectedRange } from './erasure-selection'

const props = defineProps<{
  preview?: MemoryErasurePreview
  pendingSource?: boolean
  expanded: boolean
  busy: boolean
  refreshing?: boolean
  error?: 'expired' | 'failed'
  names: ReadonlyMap<string, string>
}>()

const emit = defineEmits<{
  review: [expanded: boolean]
  refine: [ids: string[]]
  confirm: [selectedKeys: string[], ranges: Record<string, MemoryRange>]
  cancel: []
}>()

const { t } = useI18n()
const choices = ref(reviewSelection(props.preview))
const selected = computed(() => choices.value.selected)
const ranges = computed(() => choices.value.ranges)
const locked = computed(() => props.busy || props.refreshing)

// Scope changes clear the preview. A refinement replaces it in place.
watch(() => props.preview, (preview, previous) => {
  choices.value = reviewSelection(preview, previous, choices.value)
})

const sections = computed(() => {
  if (!props.preview)
    return []
  const { targets, candidates } = props.preview
  const notes = candidates.filter(item => item.kind === 'memory')
  const passages = candidates.filter(item => item.kind !== 'memory')
  return [
    { title: t('settings.pages.modules.memory-long-term.memories.related-memories'), optional: true, items: notes, hint: t('settings.pages.modules.memory-long-term.memories.review-related') },
    { title: t('settings.pages.modules.memory-long-term.memories.targets'), optional: false, items: targets },
    { title: t('settings.pages.modules.memory-long-term.memories.candidates'), optional: true, items: passages, empty: !notes.length && !props.pendingSource, hint: passages.length ? t('settings.pages.modules.memory-long-term.memories.unselected') : t('settings.pages.modules.memory-long-term.memories.no-matches') },
  ].filter(section => section.items.length || section.empty)
})

const missingSource = computed(() => props.pendingSource && props.preview?.targets.length === 0 && !props.preview.candidates.length)

const canConfirm = computed(() => {
  if (locked.value || props.error || !props.preview || (!props.preview.targets.length && !selected.value.size && !missingSource.value))
    return false
  return sections.value.every(section => section.items.every(item =>
    !item.manual || (section.optional && !selected.value.has(item.key)) || ranges.value.has(item.key),
  ))
})

function toggle(item: MemoryErasureItem, checked: boolean) {
  const key = item.key
  if (item.kind === 'memory') {
    const ids = new Set(props.preview?.selectedMemoryIds)
    if (checked)
      ids.add(key)
    else
      ids.delete(key)
    emit('refine', [...ids])
    return
  }
  if (checked) {
    selected.value.add(key)
    return
  }
  selected.value.delete(key)
  ranges.value.delete(key)
}

function identify(item: MemoryErasureItem) {
  const owner = item.persona ? props.names.get(item.persona) ?? item.persona : t('settings.pages.modules.memory-long-term.memories.general')
  const kind = {
    memory: t('settings.pages.modules.memory-long-term.memories.kind-memory'),
    message: t('settings.pages.modules.memory-long-term.memories.kind-message'),
    tool: t('settings.pages.modules.memory-long-term.memories.kind-tool'),
  }
  return t('settings.pages.modules.memory-long-term.memories.record', { owner, kind: kind[item.kind] })
}

function selectFragment(item: MemoryErasureItem, event: Event) {
  const input = event.target
  if (!(input instanceof HTMLTextAreaElement))
    return

  const range = selectedRange(item, input.selectionStart, input.selectionEnd)
  if (range)
    ranges.value.set(item.key, range)
  else
    ranges.value.delete(item.key)
}

function confirm() {
  if (canConfirm.value)
    emit('confirm', [...selected.value], Object.fromEntries(ranges.value))
}
</script>

<template>
  <div
    :class="['flex min-w-0 flex-col gap-3', 'rounded-lg p-3', 'bg-neutral-50 dark:bg-neutral-950/60']"
    @keydown.esc.stop="!busy && emit('cancel')"
  >
    <h3 :class="['text-sm font-medium']">
      {{ t('settings.pages.modules.memory-long-term.memories.review') }}
    </h3>
    <Alert v-if="error" tone="warning" live="polite">
      {{ error === 'expired' ? t('settings.pages.modules.memory-long-term.memories.expired') : t('settings.pages.modules.memory-long-term.memories.failed') }}
      <template #actions>
        <GhostButton size="sm" :disabled="busy" @click="emit('review', expanded)">
          {{ t('settings.pages.modules.memory-long-term.memories.retry') }}
        </GhostButton>
      </template>
    </Alert>
    <p v-else-if="missingSource" :class="['text-sm']">
      {{ t('settings.pages.modules.memory-long-term.memories.missing-source') }}
    </p>
    <template v-else-if="preview">
      <FieldCheckbox
        v-if="!pendingSource"
        :model-value="expanded"
        :label="t('settings.pages.modules.memory-long-term.memories.expand')"
        :description="t('settings.pages.modules.memory-long-term.memories.scope')"
        :disabled="locked"
        @update:model-value="emit('review', $event)"
      />
      <p v-if="refreshing" role="status" :class="['text-xs text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.modules.memory-long-term.memories.loading') }}
      </p>
      <section v-for="section in sections" :key="section.title" :class="['flex min-w-0 flex-col gap-2']">
        <h4 :class="['text-sm font-medium']">
          {{ section.title }}
        </h4>
        <p v-if="section.hint" :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ section.hint }}
        </p>
        <div v-for="item in section.items" :key="item.key" :class="['flex min-w-0 flex-col gap-1', 'text-sm [overflow-wrap:anywhere]']">
          <FieldCheckbox
            v-if="section.optional"
            :model-value="selected.has(item.key)"
            :disabled="locked"
            :label="identify(item)"
            @update:model-value="toggle(item, $event)"
          >
            <template #description>
              <span :class="['sr-only']">{{ item.text }}</span>
            </template>
          </FieldCheckbox>
          <div v-else :class="['text-xs text-neutral-500 dark:text-neutral-400']">
            {{ identify(item) }}
          </div>
          <p v-if="!item.manual || (section.optional && !selected.has(item.key))" :class="['whitespace-pre-wrap']">
            <template v-if="item.range && !item.manual && (!section.optional || selected.has(item.key))">
              {{ item.text.slice(0, item.range.start) }}<mark :class="['bg-red-100 text-red-800 dark:bg-red-900/40 dark:text-red-200']">{{ item.text.slice(item.range.start, item.range.end) }}</mark>{{ item.text.slice(item.range.end) }}
            </template>
            <template v-else>
              {{ item.text }}
            </template>
          </p>
          <template v-if="item.manual && (!section.optional || selected.has(item.key))">
            <label :class="['flex min-w-0 flex-col gap-1', 'text-xs text-neutral-600 dark:text-neutral-300']">
              {{ item.allowWhole ? t('settings.pages.modules.memory-long-term.memories.select-sentence') : t('settings.pages.modules.memory-long-term.memories.select-text') }}
              <Textarea
                :model-value="item.text" readonly :disabled="locked"
                :class="['max-h-42 whitespace-pre-wrap!']"
                @select="selectFragment(item, $event)"
              />
            </label>
            <div :class="['flex flex-wrap gap-1']">
              <GhostButton
                v-if="item.allowWhole" size="sm" :disabled="locked"
                @click="ranges.set(item.key, { start: 0, end: item.text.length })"
              >
                {{ t('settings.pages.modules.memory-long-term.memories.select-whole') }}
              </GhostButton>
              <GhostButton v-if="ranges.has(item.key)" size="sm" :disabled="locked" @click="ranges.delete(item.key)">
                {{ t('settings.pages.modules.memory-long-term.memories.clear-selection') }}
              </GhostButton>
            </div>
            <span v-if="ranges.has(item.key)" :class="['text-sm whitespace-pre-wrap text-red-700 dark:text-red-300']">
              {{ t('settings.pages.modules.memory-long-term.memories.selection', { text: item.text.slice(ranges.get(item.key)?.start, ranges.get(item.key)?.end) }) }}
            </span>
          </template>
        </div>
      </section>
      <p :class="['text-xs text-neutral-600 dark:text-neutral-300']">
        {{ t('settings.pages.modules.memory-long-term.memories.irreversible') }}
      </p>
    </template>
    <div v-else :class="['flex flex-col gap-2']" role="status" :aria-label="t('settings.pages.modules.memory-long-term.memories.loading')">
      <Skeleton animation="none" :class="['h-7 w-2/3']" />
      <Skeleton animation="none" :class="['h-14 w-full']" />
    </div>
    <div :class="['flex flex-wrap items-center justify-end gap-2']">
      <GhostButton size="sm" :disabled="busy" @click="emit('cancel')">
        {{ t('settings.pages.modules.memory-long-term.memories.cancel') }}
      </GhostButton>
      <GhostButton
        v-if="preview && !error"
        size="sm" icon="i-solar:trash-bin-minimalistic-bold"
        :loading="busy" :disabled="!canConfirm"
        :class="['font-bold text-red-700! dark:text-red-300!']"
        @click="confirm"
      >
        {{ missingSource ? t('settings.pages.modules.memory-long-term.memories.clear-review') : t('settings.pages.modules.memory-long-term.memories.permanent') }}
      </GhostButton>
    </div>
  </div>
</template>
