<script setup lang="ts">
import type { ManagedMemory, MemoryManagementClient, MemoryReference } from './management-client'

import { Button, Skeleton } from '@proj-airi/ui'
import { format } from 'date-fns'
import {
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogOverlay,
  AlertDialogPortal,
  AlertDialogRoot,
  AlertDialogTitle,
} from 'reka-ui'
import { computed, nextTick, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { maxSelection, memoryReference } from './management-client'
import { useMemoryBrowser } from './use-memory-browser'

const { client } = defineProps<{ client: MemoryManagementClient }>()
const { t } = useI18n()
const key = 'settings.pages.modules.memory-long-term.management'
const browser = useMemoryBrowser(client)
const { query, mode, kind, view, sort, rows, detail, history, historyCursor, listState, detailState, historyState, feedback, selection, pending, page, more, busy, policy, ready } = browser
const recallPaused = computed(() => policy.value?.recallEnabled && client.recallPaused?.value)
const correction = ref<string>()
const sourceUnavailable = ref(false)
const editor = useTemplateRef<HTMLTextAreaElement>('memory-correction')
const confirmation = shallowRef<MemoryReference[]>()
const confirmTrigger = shallowRef<HTMLElement>()
const detailTrigger = shallowRef<HTMLElement>()
const detailHeading = useTemplateRef<HTMLElement>('detail-heading')
const search = useTemplateRef<HTMLInputElement>('memory-search')

watch([client.scope, () => client.generation?.value, ready, query, kind, view, sort, mode], () => {
  confirmation.value = undefined
  correction.value = undefined
})
watch(detail, () => {
  correction.value = undefined
  sourceUnavailable.value = false
})

async function startCorrection(value: string) {
  correction.value = value
  await nextTick()
  editor.value?.focus()
}

async function openSource(memory: ManagedMemory) {
  sourceUnavailable.value = !(await client.openSource?.(memory))
}

function activeTrigger() {
  return document.activeElement instanceof HTMLElement ? document.activeElement : undefined
}

async function inspect(row: ManagedMemory) {
  detailTrigger.value = activeTrigger()
  void browser.inspect(row)
  await nextTick()
  detailHeading.value?.focus()
}

async function closeDetail() {
  browser.dismissDetail()
  await nextTick()
  if (detailTrigger.value?.isConnected)
    detailTrigger.value.focus()
  else
    search.value?.focus()
  detailTrigger.value = undefined
}

function confirmForget(items: MemoryReference[]) {
  confirmTrigger.value = activeTrigger()
  confirmation.value = items
}

function restoreConfirmationFocus(event: Event) {
  event.preventDefault()
  if (confirmTrigger.value?.isConnected)
    confirmTrigger.value.focus()
  else
    search.value?.focus()
  confirmTrigger.value = undefined
}

function forget() {
  const selection = confirmation.value
  confirmation.value = undefined
  if (selection?.length)
    void browser.mutate({ type: 'forget', selection })
}

function correct() {
  const text = correction.value?.trim()
  if (text && detail.value?.current && text !== detail.value.value)
    void browser.mutate({ type: 'correct', ...memoryReference(detail.value), text })
}
</script>

<template>
  <div :class="['flex flex-col gap-4']">
    <section v-if="!ready" :class="['rounded-xl bg-neutral-100 p-4 dark:bg-neutral-900']" role="status">
      {{ t(client.health.value === 'recovering' ? `${key}.recovering` : `${key}.unavailable`) }}
    </section>

    <template v-else>
      <section :class="['flex flex-col gap-3 rounded-xl bg-neutral-100 p-4 dark:bg-neutral-900']">
        <div :class="['grid gap-3 sm:grid-cols-2']">
          <label :class="['flex flex-col gap-1 text-sm']">
            {{ t(`${key}.search`) }}
            <input ref="memory-search" v-model="query" :placeholder="t(`${key}.search`)" type="search" maxlength="256" :class="['min-w-0 w-full rounded-lg bg-white px-3 py-2 dark:bg-neutral-800']">
          </label>
          <label v-if="client.capabilities.value.semantic" :class="['flex flex-col gap-1 text-sm']">
            {{ t(`${key}.search-mode`) }}
            <select v-model="mode" :class="['min-w-0 w-full rounded-lg bg-white px-3 py-2 dark:bg-neutral-800']">
              <option value="keyword">{{ t(`${key}.keyword`) }}</option>
              <option value="semantic">{{ t(`${key}.semantic`) }}</option>
            </select>
          </label>
        </div>
        <div :class="['grid gap-3 sm:grid-cols-3']">
          <label :class="['flex flex-col gap-1 text-sm']">
            {{ t(`${key}.category`) }}
            <select v-model="kind" :class="['min-w-0 w-full rounded-lg bg-white px-3 py-2 dark:bg-neutral-800']">
              <option value="">{{ t(`${key}.all-categories`) }}</option>
              <option v-for="option in client.capabilities.value.kinds" :key="option" :value="option">
                {{ t(`${key}.kinds.${option}`) }}
              </option>
            </select>
          </label>
          <label :class="['flex flex-col gap-1 text-sm']">
            {{ t(`${key}.state`) }}
            <select v-model="view" :class="['min-w-0 w-full rounded-lg bg-white px-3 py-2 dark:bg-neutral-800']">
              <option value="current">{{ t(`${key}.current`) }}</option>
              <option value="historical">{{ t(`${key}.historical`) }}</option>
              <option value="all">{{ t(`${key}.all-states`) }}</option>
            </select>
          </label>
          <label :class="['flex flex-col gap-1 text-sm']">
            {{ t(`${key}.sort`) }}
            <select v-model="sort" :class="['min-w-0 w-full rounded-lg bg-white px-3 py-2 dark:bg-neutral-800']">
              <option value="newest">{{ t(`${key}.newest`) }}</option>
              <option value="oldest">{{ t(`${key}.oldest`) }}</option>
            </select>
          </label>
        </div>
      </section>

      <details v-if="policy" :class="['text-sm text-neutral-600 dark:text-neutral-300']">
        <summary :class="['cursor-pointer']">
          {{ t('settings.pages.modules.memory-long-term.local.local-only') }} · {{ t('settings.pages.modules.memory-long-term.local.privacy') }}
        </summary>
        <div :class="['min-w-0 flex-1']">
          <h2 :class="['font-medium']">
            <template v-if="recallPaused">
              {{ t(`${key}.recall-paused`) }}
            </template>
            <template v-else>
              {{ t(policy.recallEnabled ? `${key}.recall-on` : `${key}.recall-off`) }}
            </template>
          </h2>
          <p v-if="recallPaused" :class="['text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.recall-paused-description`) }}
          </p>
          <p :class="['text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.retention`, { days: policy.retention.stagedSourceDays }) }}
          </p>
          <p :class="['text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.restore-unavailable`) }}
          </p>
        </div>
      </details>
      <p v-if="feedback" role="status" :class="['rounded-lg bg-neutral-100 p-3 text-sm dark:bg-neutral-900']">
        {{ t(`${key}.feedback.${feedback}`) }}
      </p>
      <section v-if="pending.length" :class="['rounded-lg bg-neutral-100 p-3 text-sm dark:bg-neutral-900']" role="status">
        <h2 :class="['font-medium']">
          {{ t(`${key}.pending-title`) }}
        </h2>
        <p v-for="receipt in pending" :key="receipt.operation">
          {{ t(`${key}.operation-progress`, { completed: receipt.completed, total: receipt.total }) }}
        </p>
      </section>

      <section v-if="detailState" :class="['flex flex-col gap-3 rounded-xl bg-neutral-100 p-4 dark:bg-neutral-900']">
        <div :class="['flex items-center justify-between gap-2']">
          <h2 ref="detail-heading" tabindex="-1" :class="['text-lg font-medium']">
            {{ t(`${key}.detail`) }}
          </h2>
          <Button type="button" @click="closeDetail">
            {{ t(`${key}.close`) }}
          </Button>
        </div>
        <div v-if="detailState === 'loading'" role="status" :class="['flex flex-col gap-2']">
          <span :class="['sr-only']">{{ t(`${key}.loading`) }}</span>
          <Skeleton aria-hidden="true" animation="none" :class="['h-24 rounded-lg']" />
        </div>
        <template v-else-if="detail">
          <p :class="['text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.kinds.${detail.kind}`) }} · {{ t(detail.current ? `${key}.current` : `${key}.historical`) }}
            · {{ t(`${key}.revision`, { number: detail.revision }) }}
          </p>
          <p :class="['whitespace-pre-wrap break-words']">
            {{ detail.value ?? t(`${key}.restricted`) }}
          </p>
          <p v-if="detail.observedAt !== null" :class="['text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.recorded`, { date: format(detail.observedAt, 'Pp') }) }}
          </p>
          <p v-if="detail.validTo !== null" :class="['text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.superseded`, { date: format(detail.validTo, 'Pp') }) }}
          </p>
          <div :class="['rounded-lg bg-white p-3 text-sm dark:bg-neutral-800']">
            <h3 :class="['font-medium']">
              {{ t(`${key}.source`) }}
            </h3>
            <p>{{ t(`${key}.source-state.${detail.source.status === 'available' ? detail.source.type : detail.source.status}`) }}</p>
            <blockquote v-if="detail.source.status === 'available' && detail.source.quote" :class="['mt-1 whitespace-pre-wrap break-words']">
              {{ detail.source.quote }}
            </blockquote>
            <Button
              v-if="client.openSource && detail.source.status === 'available' && detail.source.session && detail.source.type === 'conversation'"
              type="button"
              @click="openSource(detail)"
            >
              {{ t(`${key}.open-conversation`) }}
            </Button>
          </div>
          <p v-if="sourceUnavailable" role="status">
            {{ t(`${key}.source-state.unavailable`) }}
          </p>
          <form v-if="correction !== undefined" :class="['flex flex-col gap-2']" @submit.prevent="correct">
            <label :class="['flex flex-col gap-1 text-sm']">
              {{ t(`${key}.correction-label`) }}
              <textarea ref="memory-correction" v-model="correction" required maxlength="1024" rows="3" :class="['rounded-lg bg-white p-3 dark:bg-neutral-800']" />
            </label>
            <p :class="['text-sm text-neutral-600 dark:text-neutral-300']">
              {{ t(`${key}.correction-scope`) }}
            </p>
            <div :class="['flex flex-wrap gap-2']">
              <Button type="submit" variant="primary" :disabled="busy || !correction.trim() || correction.trim() === detail.value">
                {{ t(`${key}.save-correction`) }}
              </Button>
              <Button type="button" @click="correction = undefined">
                {{ t(`${key}.cancel`) }}
              </Button>
            </div>
          </form>
          <div v-else-if="detail.current" :class="['flex flex-wrap gap-2']">
            <Button v-if="detail.canCorrect && detail.value !== null" type="button" :disabled="busy" @click="startCorrection(detail.value)">
              {{ t(`${key}.correct`) }}
            </Button>
            <Button type="button" color="orange" :disabled="busy" @click="confirmForget([memoryReference(detail)])">
              {{ t(`${key}.forget-one`) }}
            </Button>
          </div>
          <div :class="['flex flex-col gap-2']">
            <h3 :class="['font-medium']">
              {{ t(`${key}.history`) }}
            </h3>
            <div v-if="historyState === 'loading'" role="status" :class="['flex flex-col gap-2']">
              <span :class="['sr-only']">{{ t(`${key}.loading`) }}</span>
              <Skeleton aria-hidden="true" animation="none" :class="['h-8 w-36 rounded-lg']" />
            </div>
            <p v-else-if="historyState !== 'ok'" role="status">
              {{ t(`${key}.history-unavailable`) }}
            </p>
            <ul v-else-if="history.length" :class="['flex flex-col gap-1']">
              <li v-for="revision in history" :key="revision.revision">
                <Button type="button" size="sm" :disabled="revision.revision === detail.revision" @click="inspect(revision)">
                  {{ t(`${key}.revision`, { number: revision.revision }) }} · {{ t(revision.current ? `${key}.current` : `${key}.historical`) }}
                </Button>
              </li>
            </ul>
            <p v-else>
              {{ t(`${key}.history-empty`) }}
            </p>
            <div v-if="historyCursor" :class="['flex flex-wrap gap-2']">
              <Button type="button" size="sm" @click="browser.revisions()">
                {{ t(`${key}.first-revisions`) }}
              </Button>
              <Button type="button" size="sm" @click="browser.revisions(historyCursor)">
                {{ t(`${key}.next-revisions`) }}
              </Button>
            </div>
          </div>
        </template>
        <p v-else role="status">
          {{ t(`${key}.detail-unavailable`) }}
        </p>
      </section>

      <section :aria-label="t(`${key}.results`)" :aria-busy="listState === 'loading'" :class="['flex flex-col gap-2']">
        <div v-if="selection.length" :class="['flex flex-wrap items-center gap-2 rounded-lg bg-neutral-100 p-3 dark:bg-neutral-900']">
          <p :class="['flex-1 text-sm']" role="status">
            {{ t(`${key}.selected`, { count: selection.length, limit: maxSelection }) }}
          </p>
          <Button type="button" :disabled="busy" @click="selection = []">
            {{ t(`${key}.clear-selection`) }}
          </Button>
          <Button type="button" variant="primary" color="orange" :disabled="busy" @click="confirmForget(selection)">
            {{ t(`${key}.forget-selected`) }}
          </Button>
        </div>
        <div v-if="listState === 'loading'" role="status" :class="['flex flex-col gap-2']">
          <span :class="['sr-only']">{{ t(`${key}.loading`) }}</span>
          <Skeleton v-for="row in 3" :key="row" aria-hidden="true" animation="none" :class="['h-16 rounded-lg']" />
        </div>
        <div v-else-if="listState !== 'ok'" role="status" :class="['rounded-lg bg-neutral-100 p-4 dark:bg-neutral-900']">
          <p>{{ t(`${key}.list-error`) }}</p>
          <Button type="button" @click="browser.load()">
            {{ t(`${key}.retry`) }}
          </Button>
        </div>
        <p v-else-if="!rows.length" role="status" :class="['rounded-lg bg-neutral-100 p-4 dark:bg-neutral-900']">
          {{ t(query || kind || view !== 'current' ? `${key}.no-matches` : `${key}.empty`) }}
        </p>
        <ul v-else :class="['flex flex-col gap-2']">
          <li v-for="row in rows" :key="`${row.item}:${row.revision}`" :class="['flex items-start gap-3 rounded-lg px-3 py-2', browser.selected(row) ? 'bg-primary-100 dark:bg-primary-950' : 'bg-neutral-50 dark:bg-neutral-800']">
            <input
              v-if="row.current"
              type="checkbox"
              :checked="browser.selected(row)"
              :disabled="busy || (!browser.selected(row) && selection.length >= maxSelection)"
              :aria-label="t(`${key}.select-memory`, { memory: row.value ?? t(`${key}.restricted`) })"
              :class="['mt-2 size-4 shrink-0 accent-primary-500']"
              @change="browser.toggle(row)"
            >
            <button type="button" :class="['min-w-0 flex-1 rounded-md p-1 text-left hover:bg-neutral-100 focus-visible:outline-primary-500 dark:hover:bg-neutral-700']" @click="inspect(row)">
              <span :class="['block truncate font-medium']">{{ row.value ?? t(`${key}.restricted`) }}</span>
              <span :class="['text-sm text-neutral-600 dark:text-neutral-300']">
                {{ t(`${key}.kinds.${row.kind}`) }} · {{ t(row.current ? `${key}.current` : `${key}.historical`) }}
              </span>
            </button>
          </li>
        </ul>
        <nav v-if="page > 1 || more" :aria-label="t(`${key}.pagination`)" :class="['flex items-center justify-between gap-2']">
          <Button type="button" :disabled="page <= 1 || listState !== 'ok'" @click="browser.load(page - 1)">
            {{ t(`${key}.previous`) }}
          </Button>
          <span role="status">{{ t(`${key}.page`, { page }) }}</span>
          <Button type="button" :disabled="!more || listState !== 'ok'" @click="browser.load(page + 1)">
            {{ t(`${key}.next`) }}
          </Button>
        </nav>
      </section>
    </template>

    <AlertDialogRoot :open="!!confirmation" @update:open="open => { if (!open) confirmation = undefined }">
      <AlertDialogPortal>
        <AlertDialogOverlay :class="['fixed inset-0 z-100 bg-black/50 backdrop-blur-sm']" />
        <AlertDialogContent
          :class="['fixed left-1/2 top-1/2 z-100 max-w-md w-[calc(100%-2rem)] rounded-xl bg-white p-6 shadow-xl -translate-x-1/2 -translate-y-1/2 dark:bg-neutral-800']"
          @close-auto-focus="restoreConfirmationFocus"
        >
          <AlertDialogTitle :class="['mb-3 text-lg font-semibold']">
            {{ t(`${key}.confirm-title`, { count: confirmation?.length ?? 0 }) }}
          </AlertDialogTitle>
          <AlertDialogDescription :class="['mb-6 text-sm text-neutral-600 dark:text-neutral-300']">
            {{ t(`${key}.confirm-scope`) }}
          </AlertDialogDescription>
          <div :class="['flex justify-end gap-2']">
            <AlertDialogCancel as-child>
              <Button type="button">
                {{ t(`${key}.cancel`) }}
              </Button>
            </AlertDialogCancel>
            <Button type="button" variant="primary" color="orange" @click="forget">
              {{ t(`${key}.confirm-forget`) }}
            </Button>
          </div>
        </AlertDialogContent>
      </AlertDialogPortal>
    </AlertDialogRoot>
  </div>
</template>
