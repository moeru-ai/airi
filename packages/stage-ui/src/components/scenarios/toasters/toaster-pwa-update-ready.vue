<script setup lang="ts">
import type { MorphIslandVariant } from '@proj-airi/ui'

import type { PWAUpdateStatus, ToasterPWAUpdateLayout } from './types'

import { AnimatedHeight, Button, IconButton, MorphIsland, Progress } from '@proj-airi/ui'
import { breakpointsTailwind, useBreakpoints } from '@vueuse/core'
import { computed, inject, ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { ToasterRootInjectionKey } from './constants'

const props = withDefaults(defineProps<{
  id?: string
  status?: Exclude<PWAUpdateStatus, 'idle'>
  progress?: number
  layout?: ToasterPWAUpdateLayout
  islandVariant?: MorphIslandVariant
  defaultExpanded?: boolean
  collapseOnOutsideClick?: boolean
}>(), {
  id: undefined,
  status: 'ready',
  progress: undefined,
  layout: 'auto',
  islandVariant: 'liquid',
  defaultExpanded: false,
  collapseOnOutsideClick: true,
})

const emits = defineEmits<{
  (e: 'update'): void
  (e: 'dismiss'): void
  (e: 'retry'): void
}>()

const { t } = useI18n()
const breakpoints = useBreakpoints(breakpointsTailwind)
const isViewportMobile = breakpoints.smaller('md')

const toastRoot = inject(ToasterRootInjectionKey, {
  close: (id: string) => console.warn('No toast root provided, cannot close toast', id),
})

const expanded = ref(props.defaultExpanded)

watch(() => props.status, (next) => {
  if (next === 'updating') {
    expanded.value = false
  }
})

const clampedProgress = computed(() => {
  if (typeof props.progress !== 'number' || Number.isNaN(props.progress)) {
    return undefined
  }
  return Math.min(100, Math.max(0, Math.round(props.progress)))
})

const isDownloading = computed(() => props.status === 'downloading')
const isReady = computed(() => props.status === 'ready')
const isUpdating = computed(() => props.status === 'updating')
const isError = computed(() => props.status === 'error')
const isLiquid = computed(() => props.islandVariant === 'liquid')

const isMobile = computed(() => {
  if (props.layout === 'mobile') {
    return true
  }
  if (props.layout === 'desktop') {
    return false
  }
  return isViewportMobile.value
})

const canToggleExpand = computed(() => isMobile.value && !isUpdating.value)

const titleText = computed(() => {
  if (isDownloading.value) {
    return t('base.toaster.pwaUpdateReady.downloading.title')
  }
  if (isUpdating.value) {
    return t('base.toaster.pwaUpdateReady.updating.title')
  }
  if (isError.value) {
    return t('base.toaster.pwaUpdateReady.error.title')
  }
  return t('base.toaster.pwaUpdateReady.ready.title')
})

const descriptionText = computed(() => {
  if (isDownloading.value) {
    return t('base.toaster.pwaUpdateReady.downloading.description')
  }
  if (isUpdating.value) {
    return t('base.toaster.pwaUpdateReady.updating.description')
  }
  if (isError.value) {
    return t('base.toaster.pwaUpdateReady.error.description')
  }
  return t('base.toaster.pwaUpdateReady.ready.description')
})

const iconClass = computed(() => {
  if (isDownloading.value) {
    return 'i-mingcute:download-2-line'
  }
  if (isError.value) {
    return 'i-mingcute:warning-line'
  }
  return 'i-mingcute:refresh-2-line'
})

const iconColorClass = computed(() => {
  if (isError.value) {
    return isLiquid.value ? 'text-amber-400' : 'text-amber-500 dark:text-amber-400'
  }
  return isLiquid.value ? 'text-primary-400' : 'text-primary-500 dark:text-primary-400'
})

function handleToggleExpand() {
  if (!canToggleExpand.value) {
    return
  }
  expanded.value = !expanded.value
}

function handleUpdate() {
  if (isUpdating.value) {
    return
  }
  emits('update')
}

function handleRetry() {
  emits('retry')
}

function handleDismiss() {
  if (isUpdating.value) {
    return
  }
  emits('dismiss')
  if (props.id) {
    toastRoot.close(props.id)
  }
}
</script>

<template>
  <!-- Mobile: MorphIsland (glass GPU FLIP or liquid SVG gooey) -->
  <MorphIsland
    v-if="isMobile"
    v-model:expanded="expanded"
    role="status"
    aria-live="polite"
    :variant="props.islandVariant"
    :collapse-on-outside-click="props.collapseOnOutsideClick"
    :data-pwa-status="props.status"
    data-pwa-layout="mobile"
    :data-pwa-expanded="String(expanded)"
  >
    <template #trigger>
      <button
        type="button"
        :aria-expanded="canToggleExpand ? expanded : undefined"
        :disabled="!canToggleExpand"
        :class="[
          'w-full flex items-center gap-2 text-left',
          'bg-transparent outline-none rounded-xl',
          'focus-visible:outline-2 focus-visible:outline-primary-500 focus-visible:outline-offset-2',
          canToggleExpand ? 'cursor-pointer' : 'cursor-default',
        ]"
        @click="handleToggleExpand"
      >
        <span
          aria-hidden="true"
          :class="['relative size-4 shrink-0', iconColorClass]"
        >
          <Transition name="pwa-icon-swap">
            <span
              :key="props.status"
              :class="[
                iconClass,
                'absolute inset-0 block size-4',
                isUpdating ? 'animate-spin' : '',
              ]"
            />
          </Transition>
        </span>

        <span
          :class="[
            'relative min-w-0 flex-1 text-[13px] leading-5 font-medium',
            isLiquid ? 'text-neutral-50' : 'text-neutral-900 dark:text-neutral-50',
          ]"
        >
          <Transition name="pwa-swap">
            <span :key="titleText" :class="['block truncate']">{{ titleText }}</span>
          </Transition>
        </span>

        <span
          v-if="isDownloading && clampedProgress !== undefined"
          :class="[
            'shrink-0 font-mono text-xs tabular-nums',
            isLiquid ? 'text-neutral-400' : 'text-neutral-500 dark:text-neutral-400',
          ]"
        >
          {{ clampedProgress }}%
        </span>

        <span
          v-else-if="isDownloading && !expanded"
          aria-hidden="true"
          :class="[
            'size-1.5 shrink-0 rounded-full',
            isLiquid ? 'bg-primary-400' : 'bg-primary-500 dark:bg-primary-400',
            'animate-pulse',
          ]"
        />

        <span
          v-if="canToggleExpand"
          aria-hidden="true"
          :class="[
            'i-mingcute:down-line size-4 shrink-0',
            isLiquid ? 'text-neutral-400' : 'text-neutral-400 dark:text-neutral-500',
            'transition-transform duration-250 ease-[cubic-bezier(0.22,1.12,0.36,1)]',
            expanded ? 'rotate-180' : '',
          ]"
        />
      </button>
    </template>

    <div :class="['flex flex-col gap-3 pt-1.5']">
      <div :class="['relative']">
        <Transition name="pwa-swap">
          <div
            :key="descriptionText"
            :class="[
              'text-xs leading-4.5',
              isLiquid ? 'text-neutral-300' : 'text-neutral-500 dark:text-neutral-400',
            ]"
          >
            {{ descriptionText }}
          </div>
        </Transition>
      </div>

      <!-- The controls change with their kind. Ready and updating share theirs, so the update button only turns to loading. -->
      <div :class="['relative']">
        <Transition name="pwa-swap">
          <div v-if="isDownloading" key="progress" :class="['flex flex-col gap-3']">
            <Progress
              :progress="clampedProgress ?? 0"
              :indeterminate="clampedProgress === undefined"
              size-class="h-1.5"
              :bar-class="isLiquid ? 'bg-primary-400' : 'bg-primary-500 dark:bg-primary-400'"
              :track-class="isLiquid ? 'bg-white/15' : 'bg-neutral-200/80 dark:bg-neutral-800'"
            />

            <div :class="['flex justify-end']">
              <Button
                size="sm"
                color="neutral"
                variant="secondary"
                :class="[
                  'min-h-8',
                  isLiquid ? 'bg-white/12! text-neutral-100! hover:bg-white/18!' : '',
                ]"
                @click="handleDismiss"
              >
                <span :class="['truncate']">
                  {{ t('base.toaster.pwaUpdateReady.action.dismiss') }}
                </span>
              </Button>
            </div>
          </div>

          <div
            v-else-if="isReady || isUpdating"
            key="update"
            :class="['grid grid-cols-2 gap-2']"
          >
            <Button
              size="sm"
              color="neutral"
              variant="secondary"
              :disabled="isUpdating"
              :class="[
                'min-h-9 w-full',
                isLiquid ? 'bg-white/12! text-neutral-100! hover:bg-white/18!' : '',
              ]"
              @click="handleDismiss"
            >
              <span :class="['truncate']">
                {{ t('base.toaster.pwaUpdateReady.action.notNow') }}
              </span>
            </Button>
            <Button
              size="sm"
              color="primary"
              variant="primary"
              :loading="isUpdating"
              :class="['min-h-9 w-full']"
              @click="handleUpdate"
            >
              <span
                v-if="!isUpdating"
                :class="['i-mingcute:refresh-2-line size-4 shrink-0']"
              />
              <span :class="['truncate']">
                {{ isUpdating ? t('base.toaster.pwaUpdateReady.action.reloading') : t('base.toaster.pwaUpdateReady.action.ok') }}
              </span>
            </Button>
          </div>

          <div
            v-else-if="isError"
            key="retry"
            :class="['grid grid-cols-2 gap-2']"
          >
            <Button
              size="sm"
              color="neutral"
              variant="secondary"
              :class="[
                'min-h-9 w-full',
                isLiquid ? 'bg-white/12! text-neutral-100! hover:bg-white/18!' : '',
              ]"
              @click="handleDismiss"
            >
              <span :class="['truncate']">
                {{ t('base.toaster.pwaUpdateReady.action.notNow') }}
              </span>
            </Button>
            <Button
              size="sm"
              color="primary"
              variant="primary"
              :class="['min-h-9 w-full']"
              @click="handleRetry"
            >
              <span :class="['i-mingcute:refresh-2-line size-4 shrink-0']" />
              <span :class="['truncate']">
                {{ t('base.toaster.pwaUpdateReady.action.retry') }}
              </span>
            </Button>
          </div>
        </Transition>
      </div>
    </div>
  </MorphIsland>

  <!-- Desktop: compact bottom-right card with smooth AnimatedHeight transitions -->
  <div
    v-else
    role="status"
    aria-live="polite"
    :data-pwa-status="props.status"
    data-pwa-layout="desktop"
    data-pwa-expanded="true"
    :class="[
      'w-88 max-w-full rounded-2xl',
      'backdrop-blur-xl shadow-lg',
      'bg-neutral-50/90 dark:bg-neutral-900/90',
      'ring-1 ring-neutral-950/6 dark:ring-white/10',
      'text-neutral-900 dark:text-neutral-50',
    ]"
  >
    <AnimatedHeight align="end">
      <div :class="['flex flex-col gap-3 p-3.5']">
        <div :class="['flex items-start gap-2.5']">
          <div
            aria-hidden="true"
            :class="['flex h-5 shrink-0 items-center', iconColorClass]"
          >
            <span :class="['relative size-4.5']">
              <Transition name="pwa-icon-swap">
                <span
                  :key="props.status"
                  :class="[
                    iconClass,
                    'absolute inset-0 block size-4.5',
                    isUpdating ? 'animate-spin' : '',
                  ]"
                />
              </Transition>
            </span>
          </div>

          <div :class="['min-w-0 flex-1 flex flex-col gap-0.5']">
            <div :class="['flex items-center justify-between gap-2']">
              <div :class="['relative min-w-0 text-sm font-medium leading-5 text-neutral-900 dark:text-neutral-50']">
                <Transition name="pwa-swap">
                  <span :key="titleText" :class="['block']">{{ titleText }}</span>
                </Transition>
              </div>
              <span
                v-if="isDownloading && clampedProgress !== undefined"
                :class="[
                  'shrink-0 font-mono text-xs tabular-nums',
                  'text-neutral-500 dark:text-neutral-400',
                ]"
              >
                {{ clampedProgress }}%
              </span>
            </div>

            <div :class="['relative text-xs leading-4.5 text-neutral-500 dark:text-neutral-400']">
              <Transition name="pwa-swap">
                <div :key="descriptionText">
                  {{ descriptionText }}
                </div>
              </Transition>
            </div>
          </div>

          <IconButton
            v-if="isDownloading"
            :aria-label="t('base.toaster.pwaUpdateReady.action.dismiss')"
            :title="t('base.toaster.pwaUpdateReady.action.dismiss')"
            :class="[
              '-my-0.5 -mr-1 size-6 rounded-lg',
              'text-neutral-400 hover:bg-neutral-500/10 hover:text-neutral-700 dark:text-neutral-500 dark:hover:text-neutral-200',
              'focus-visible:outline-2 focus-visible:outline-primary-500',
            ]"
            @click="handleDismiss"
          >
            <span aria-hidden="true" :class="['i-mingcute:close-line size-4']" />
          </IconButton>
        </div>

        <!-- The controls change with their kind. Ready and updating share theirs, so the update button only turns to loading. -->
        <div :class="['relative']">
          <Transition name="pwa-swap">
            <Progress
              v-if="isDownloading"
              key="progress"
              :progress="clampedProgress ?? 0"
              :indeterminate="clampedProgress === undefined"
              size-class="h-1.5"
              bar-class="bg-primary-500 dark:bg-primary-400"
              track-class="bg-neutral-200/80 dark:bg-neutral-800"
            />

            <div
              v-else-if="isReady || isUpdating"
              key="update"
              :class="['flex items-center justify-end gap-2']"
            >
              <Button
                size="sm"
                color="neutral"
                variant="secondary"
                :disabled="isUpdating"
                :class="['min-w-18']"
                @click="handleDismiss"
              >
                <span :class="['truncate']">
                  {{ t('base.toaster.pwaUpdateReady.action.notNow') }}
                </span>
              </Button>
              <Button
                size="sm"
                color="primary"
                variant="primary"
                :loading="isUpdating"
                :class="['min-w-24']"
                @click="handleUpdate"
              >
                <span
                  v-if="!isUpdating"
                  :class="['i-mingcute:refresh-2-line size-4 shrink-0']"
                />
                <span :class="['truncate']">
                  {{ isUpdating ? t('base.toaster.pwaUpdateReady.action.reloading') : t('base.toaster.pwaUpdateReady.action.ok') }}
                </span>
              </Button>
            </div>

            <div
              v-else-if="isError"
              key="retry"
              :class="['flex items-center justify-end gap-2']"
            >
              <Button
                size="sm"
                color="neutral"
                variant="secondary"
                :class="['min-w-18']"
                @click="handleDismiss"
              >
                <span :class="['truncate']">
                  {{ t('base.toaster.pwaUpdateReady.action.notNow') }}
                </span>
              </Button>
              <Button
                size="sm"
                color="primary"
                variant="primary"
                :class="['min-w-24']"
                @click="handleRetry"
              >
                <span :class="['i-mingcute:refresh-2-line size-4 shrink-0']" />
                <span :class="['truncate']">
                  {{ t('base.toaster.pwaUpdateReady.action.retry') }}
                </span>
              </Button>
            </div>
          </Transition>
        </div>
      </div>
    </AnimatedHeight>
  </div>
</template>

<style scoped>
.pwa-icon-swap-enter-active,
.pwa-icon-swap-leave-active {
  transition:
    opacity 180ms ease,
    transform 220ms cubic-bezier(0.22, 1.15, 0.36, 1),
    filter 180ms ease;
}

.pwa-icon-swap-enter-from,
.pwa-icon-swap-leave-to {
  opacity: 0;
  transform: scale(0.75);
  filter: blur(2px);
}

/*
 * A change of the state swaps the title, the description, and the controls with the timing of the icon. The new
 * text rises in as the old text rises out. The old one leaves the flow, so the island and the card size to the new
 * one in one motion.
 */
.pwa-swap-enter-active,
.pwa-swap-leave-active {
  transition:
    opacity 180ms ease,
    transform 220ms cubic-bezier(0.22, 1.15, 0.36, 1),
    filter 180ms ease;
}

.pwa-swap-leave-active {
  position: absolute;
  inset-inline: 0;
  top: 0;
}

.pwa-swap-enter-from {
  opacity: 0;
  transform: translateY(4px);
  filter: blur(2px);
}

.pwa-swap-leave-to {
  opacity: 0;
  transform: translateY(-4px);
  filter: blur(2px);
}

@media (prefers-reduced-motion: reduce) {
  .pwa-icon-swap-enter-active,
  .pwa-icon-swap-leave-active,
  .pwa-swap-enter-active,
  .pwa-swap-leave-active {
    transition: none;
  }
}
</style>
