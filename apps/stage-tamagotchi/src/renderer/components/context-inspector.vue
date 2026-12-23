<script setup lang="ts">
import type { ContextProjectionGroupKind, ContextTokenReading } from '@proj-airi/stage-ui/stores/devtools/context-projection'

import { ChatToolCallScrollArea } from '@proj-airi/stage-ui/components'
import { useLastChatRequest } from '@proj-airi/stage-ui/composables/use-last-chat-request'
import { SCROLL_EDGE_FADE_LENGTH, useScrollEdgeFade } from '@proj-airi/stage-ui/composables/use-scroll-edge-fade'
import { contextWindowFill, describeContextTokenReadings, groupProjectionSections } from '@proj-airi/stage-ui/stores/devtools/context-observability'
import { DropdownMenu, GhostButton, TRANSITION_VERTICAL_DURATION, TransitionVertical } from '@proj-airi/ui'
import { usePreferredReducedMotion } from '@vueuse/core'
import { computed, shallowRef, useTemplateRef } from 'vue'
import { useI18n } from 'vue-i18n'

const { t } = useI18n()
const request = useLastChatRequest()
const expandedKind = shallowRef<ContextProjectionGroupKind>()
const expandedSectionId = shallowRef<string>()
const reducedMotion = usePreferredReducedMotion()
const edgeDuration = computed(() => reducedMotion.value === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION)
const fadeStyle = useScrollEdgeFade(useTemplateRef<HTMLElement>('scroller'), 'y', useTemplateRef<HTMLElement>('sections'))

const kindTone: Record<ContextProjectionGroupKind, string> = {
  'system-context': 'bg-neutral-400',
  'conversation': 'bg-primary-500',
  'tool-call': 'bg-amber-500',
  'tool-result': 'bg-emerald-500',
  'tool-schema': 'bg-sky-500',
  'framing': 'bg-neutral-500',
}

const breakdown = computed(() => request.value?.breakdown)
const measuredUsage = computed(() => request.value?.measuredUsage)
const reportedInputTokens = computed(() => request.value?.reportedInputTokens)

const groups = computed(() => breakdown.value ? groupProjectionSections(breakdown.value) : [])

const measuredInputTokens = computed(() => measuredUsage.value?.source === 'unavailable' ? undefined : measuredUsage.value?.inputTokens)
const contextWindowTokens = computed(() => request.value?.contextWindowTokens)
const windowUsage = computed(() => contextWindowFill(
  contextWindowTokens.value,
  reportedInputTokens.value,
  measuredInputTokens.value,
))

const windowLabel = computed(() => {
  const usage = windowUsage.value
  if (!usage)
    return undefined
  return usage.over
    ? t('tamagotchi.stage.chat-window.context-inspector.window-over', { percent: usage.label })
    : t('tamagotchi.stage.chat-window.context-inspector.window-full', { percent: usage.label })
})
/** The name of the button. It also reads the usage, which the ring shows only as a shape. */
const triggerLabel = computed(() => [t('tamagotchi.stage.chat-window.context-inspector.open'), windowLabel.value].filter(Boolean).join(' · '))

/** The tokens of the last request, reported by the provider or else counted here. */
const usedTokens = computed(() => reportedInputTokens.value ?? measuredInputTokens.value)

const tokenReadings = computed(() => describeContextTokenReadings({
  measuredInputTokens: measuredUsage.value?.inputTokens,
  measuredSource: measuredUsage.value?.source,
  estimateTokens: measuredUsage.value?.estimateTokens,
  reportedInputTokens: reportedInputTokens.value,
}))

/** Width of the filled composition track. Uses reported window fill when it exists. */
const compositionFill = computed(() => windowUsage.value?.bar ?? 100)

function formatBytes(bytes: number) {
  if (!Number.isFinite(bytes) || bytes <= 0)
    return '0 B'
  if (bytes < 1024)
    return `${bytes} B`
  const units = ['KB', 'MB', 'GB']
  let value = bytes / 1024
  let unitIndex = 0
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024
    unitIndex += 1
  }
  return `${value.toFixed(1)} ${units[unitIndex]}`
}

const tokenFormat = new Intl.NumberFormat(undefined, { maximumFractionDigits: 0 })

function formatShare(bytes: number, total: number) {
  if (total <= 0)
    return '0%'
  return `${((bytes / total) * 100).toFixed(1)}%`
}

function kindLabel(kind: ContextProjectionGroupKind) {
  if (kind === 'framing')
    return t('tamagotchi.stage.chat-window.context-inspector.framing')
  switch (kind) {
    case 'system-context': return t('tamagotchi.stage.chat-window.context-inspector.kind.system-context')
    case 'conversation': return t('tamagotchi.stage.chat-window.context-inspector.kind.conversation')
    case 'tool-call': return t('tamagotchi.stage.chat-window.context-inspector.kind.tool-call')
    case 'tool-result': return t('tamagotchi.stage.chat-window.context-inspector.kind.tool-result')
    case 'tool-schema': return t('tamagotchi.stage.chat-window.context-inspector.kind.tool-schema')
  }
}

function segmentWidth(bytes: number) {
  const total = breakdown.value?.totalBytes ?? 0
  if (total <= 0)
    return '0%'
  return `${(bytes / total) * 100}%`
}

function toggleKind(kind: ContextProjectionGroupKind) {
  if (expandedKind.value === kind) {
    expandedKind.value = undefined
    expandedSectionId.value = undefined
    return
  }
  expandedKind.value = kind
  expandedSectionId.value = undefined
}

function toggleSection(id: string) {
  expandedSectionId.value = expandedSectionId.value === id ? undefined : id
}

function readingLabel(value: ContextTokenReading['kind']) {
  switch (value) {
    case 'measured': return t('tamagotchi.stage.chat-window.context-inspector.reading.measured')
    case 'reported': return t('tamagotchi.stage.chat-window.context-inspector.reading.reported')
    case 'estimated': return t('tamagotchi.stage.chat-window.context-inspector.reading.estimated')
  }
}

function sourceLabel(value: NonNullable<ContextTokenReading['source']>) {
  switch (value) {
    case 'provider-counted': return t('tamagotchi.stage.chat-window.context-inspector.source.provider-counted')
    case 'local-tokenizer': return t('tamagotchi.stage.chat-window.context-inspector.source.local-tokenizer')
    case 'estimated': return t('tamagotchi.stage.chat-window.context-inspector.source.estimated')
    case 'unavailable': return t('tamagotchi.stage.chat-window.context-inspector.source.unavailable')
  }
}
</script>

<template>
  <DropdownMenu side="top" align="start" :modal="false" :content-class="['w-80 p-0!']">
    <template #trigger>
      <GhostButton
        size="unset"
        data-testid="context-inspector-toggle"
        :class="['size-9']"
        :aria-label="triggerLabel"
        :title="triggerLabel"
      >
        <span v-if="windowUsage?.over" aria-hidden="true" :class="['i-solar:danger-circle-linear size-5 shrink-0', 'text-amber-600 dark:text-amber-400']" />
        <span
          v-else-if="windowUsage"
          aria-hidden="true"
          :class="['context-ring size-5 shrink-0 rounded-full', 'text-primary-500']"
          :style="{ '--context-fill': `${windowUsage.bar}%` }"
        />
        <span v-else :class="['i-solar:pie-chart-2-bold-duotone size-5 shrink-0']" />
      </GhostButton>
    </template>

    <div data-testid="context-inspector" :class="['flex max-h-96 flex-col']">
      <div :class="['flex flex-col gap-2 px-3 pt-2.5 pb-2']">
        <div :class="['flex items-center justify-between gap-2']">
          <p :class="['truncate text-sm font-medium']">
            {{ t('tamagotchi.stage.chat-window.context-inspector.title') }}
          </p>
          <p
            v-if="request?.model"
            data-testid="context-model"
            :class="['max-w-[55%] truncate text-xs text-neutral-500 dark:text-neutral-400']"
          >
            {{ request.model }}
            <span v-if="request.providerId" data-testid="context-provider">· {{ request.providerId }}</span>
          </p>
        </div>

        <p v-if="!request" data-testid="context-inspector-empty" :class="['text-xs text-neutral-500 dark:text-neutral-400']">
          {{ t('tamagotchi.stage.chat-window.context-inspector.empty') }}
        </p>

        <template v-else>
          <div :class="['flex items-end justify-between gap-2']">
            <p
              v-if="windowUsage"
              data-testid="context-window-usage"
              :data-percent="windowUsage.label"
              :data-over="windowUsage.over ? 'true' : undefined"
              :class="[
                'text-sm font-medium tabular-nums',
                windowUsage.over ? 'text-amber-600 dark:text-amber-400' : '',
              ]"
            >
              {{ windowLabel }}
            </p>
            <!-- The provider reported the usage, and the size of the context window of this model is not known. -->
            <p v-else-if="usedTokens !== undefined" data-testid="context-used-tokens" :class="['text-sm font-medium tabular-nums']">
              {{ t('tamagotchi.stage.chat-window.context-inspector.used-tokens', { count: tokenFormat.format(usedTokens) }) }}
            </p>
            <p
              v-else
              data-testid="context-usage-unavailable"
              :class="['text-xs text-neutral-500 dark:text-neutral-400']"
            >
              {{ t('tamagotchi.stage.chat-window.context-inspector.usage-unavailable') }}
            </p>
            <p
              v-if="contextWindowTokens && windowUsage"
              data-testid="context-window"
              :class="['text-xs tabular-nums text-neutral-500 dark:text-neutral-400']"
            >
              <span data-testid="context-reported-input">{{ tokenFormat.format(usedTokens ?? 0) }}</span>
              /
              {{ tokenFormat.format(contextWindowTokens) }}
              {{ t('tamagotchi.stage.chat-window.context-inspector.tokens') }}
            </p>
            <p
              v-else-if="breakdown"
              data-testid="context-serialized-bytes"
              :class="['text-xs tabular-nums text-neutral-500 dark:text-neutral-400']"
            >
              {{ formatBytes(breakdown.totalBytes) }}
            </p>
          </div>

          <div
            v-if="groups.length > 0"
            data-testid="context-composition-bar"
            :class="['h-1.5 overflow-hidden rounded-full bg-neutral-200 dark:bg-neutral-700']"
          >
            <div
              :class="['flex h-full overflow-hidden']"
              :style="{ width: `${compositionFill}%` }"
            >
              <span
                v-for="group in groups"
                :key="group.kind"
                :class="[kindTone[group.kind], 'h-full shrink-0']"
                :style="{ width: segmentWidth(group.totalBytes) }"
                :title="`${kindLabel(group.kind)} ${formatShare(group.totalBytes, breakdown?.totalBytes ?? 0)}`"
              />
            </div>
          </div>

          <ul
            v-if="tokenReadings.readings.length > 0"
            data-testid="context-token-readings"
            :class="['m-0 flex list-none flex-col gap-1 p-0 text-xs']"
          >
            <li
              v-for="reading in tokenReadings.readings"
              :key="reading.kind"
              :data-testid="`context-token-${reading.kind}`"
              :class="['flex items-baseline justify-between gap-2']"
            >
              <span :class="['text-neutral-500 dark:text-neutral-400']">
                {{ readingLabel(reading.kind) }}
              </span>
              <span :class="['tabular-nums']">
                <template v-if="reading.tokens == null">
                  {{ t('tamagotchi.stage.chat-window.context-inspector.reading-unknown') }}
                </template>
                <template v-else>
                  {{ tokenFormat.format(reading.tokens) }}
                  <span v-if="reading.source">
                    {{ sourceLabel(reading.source) }}
                  </span>
                </template>
              </span>
            </li>
          </ul>
          <p
            v-if="tokenReadings.deltaTokens != null"
            data-testid="context-token-delta"
            :class="['text-xs tabular-nums text-neutral-500 dark:text-neutral-400']"
          >
            {{ t('tamagotchi.stage.chat-window.context-inspector.reading-delta', { count: tokenReadings.deltaTokens }) }}
          </p>

          <p v-if="breakdown" data-testid="context-bytes-note" :class="['text-xs text-neutral-500 dark:text-neutral-400']">
            {{ t('tamagotchi.stage.chat-window.context-inspector.bytes-note') }}
            <span data-testid="context-reported-usage" :class="['tabular-nums']">
              · {{ formatBytes(breakdown.totalBytes) }}
            </span>
          </p>
        </template>
      </div>

      <div
        v-if="groups.length > 0"
        ref="scroller"
        :class="[
          'min-h-0 overflow-y-auto',
          'mask-[linear-gradient(to_bottom,transparent,black_var(--fade-top),black_calc(100%_-_var(--fade-bottom)),transparent)]',
        ]"
        :style="[fadeStyle, { scrollPaddingBlock: `${SCROLL_EDGE_FADE_LENGTH}px` }]"
      >
        <ol ref="sections" data-testid="context-sections" :class="['flex flex-col px-1 pb-1']">
          <li
            v-for="group in groups"
            :key="group.kind"
            :data-kind="group.kind"
            :data-title="kindLabel(group.kind)"
          >
            <button
              type="button"
              data-testid="context-group-expand"
              :aria-expanded="expandedKind === group.kind"
              :class="[
                'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left',
                'hover:bg-neutral-100 dark:hover:bg-neutral-700/70',
                'outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-300',
              ]"
              @click="toggleKind(group.kind)"
            >
              <span :class="[kindTone[group.kind], 'size-2.5 shrink-0 rounded-sm']" />
              <span :class="['min-w-0 flex-1 truncate text-sm']">{{ kindLabel(group.kind) }}</span>
              <span data-testid="context-section-share" :class="['shrink-0 text-xs tabular-nums text-neutral-500']">
                {{ formatBytes(group.totalBytes) }}
              </span>
            </button>

            <TransitionVertical :duration="edgeDuration">
              <ol
                v-if="expandedKind === group.kind && group.sections.length > 0"
                :class="['mb-1 ml-3 flex flex-col pl-1']"
              >
                <li
                  v-for="section in group.sections"
                  :key="section.id"
                  :data-kind="section.kind"
                  :data-title="section.title"
                >
                  <!-- A stored request keeps the sizes without the text, so its rows have nothing to unfold. -->
                  <component
                    :is="section.preview === undefined ? 'div' : 'button'"
                    :type="section.preview === undefined ? undefined : 'button'"
                    data-testid="context-section-expand"
                    :aria-expanded="section.preview === undefined ? undefined : expandedSectionId === section.id"
                    :class="[
                      'flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left',
                      section.preview === undefined ? '' : [
                        'hover:bg-neutral-100 dark:hover:bg-neutral-700/70',
                        'outline-none focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary-300',
                      ],
                    ]"
                    @click="section.preview === undefined || toggleSection(section.id)"
                  >
                    <span :class="['min-w-0 flex-1 truncate text-xs text-neutral-600 dark:text-neutral-300']">
                      {{ section.title }}
                    </span>
                    <span :class="['shrink-0 text-xs tabular-nums text-neutral-500']">
                      {{ formatBytes(section.totalBytes) }}
                    </span>
                  </component>
                  <TransitionVertical :duration="edgeDuration">
                    <div
                      v-if="section.preview !== undefined && expandedSectionId === section.id"
                      :class="['mb-1 flex flex-col gap-1 px-2']"
                    >
                      <div :class="['grid grid-cols-2 gap-2 text-xs tabular-nums text-neutral-500']">
                        <p data-testid="context-section-text">
                          {{ t('tamagotchi.stage.chat-window.context-inspector.text') }}
                          {{ formatBytes(section.textBytes) }}
                        </p>
                        <p data-testid="context-section-image">
                          {{ t('tamagotchi.stage.chat-window.context-inspector.images') }}
                          {{ formatBytes(section.imageBytes) }}
                        </p>
                      </div>
                      <ChatToolCallScrollArea :class="['max-h-40! shrink-0']">
                        <pre
                          data-testid="context-section-preview"
                          data-expanded="true"
                          :class="['whitespace-pre-wrap break-all text-xs text-neutral-600 dark:text-neutral-300']"
                        >{{ section.preview }}</pre>
                      </ChatToolCallScrollArea>
                    </div>
                  </TransitionVertical>
                </li>
              </ol>
              <p
                v-else-if="expandedKind === group.kind && group.kind === 'framing'"
                data-testid="context-framing-share"
                :class="['px-2 pb-1 text-xs text-neutral-500']"
              >
                {{ formatShare(group.totalBytes, breakdown?.totalBytes ?? 0) }}
              </p>
            </TransitionVertical>
          </li>
        </ol>
      </div>
    </div>
  </DropdownMenu>
</template>

<style scoped>
.context-ring {
  background: conic-gradient(currentColor var(--context-fill), color-mix(in srgb, currentColor 28%, transparent) 0);
  -webkit-mask: radial-gradient(farthest-side, transparent 62%, #000 63%);
  mask: radial-gradient(farthest-side, transparent 62%, #000 63%);
}
</style>
