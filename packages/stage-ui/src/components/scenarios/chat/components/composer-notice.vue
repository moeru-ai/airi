<script setup lang="ts">
export type ChatComposerNoticeTone = 'primary' | 'neutral' | 'warning'

const props = withDefaults(defineProps<{
  visible?: boolean
  tone?: ChatComposerNoticeTone
  icon?: string
  message: string
  actionLabel?: string
  actionTestId?: string
  dismissible?: boolean
  dismissLabel?: string
  dismissTestId?: string
  noticeTestId?: string
}>(), {
  visible: true,
  tone: 'primary',
  dismissible: true,
})

const emit = defineEmits<{
  action: []
  dismiss: []
}>()

const toneSurfaceClasses: Record<ChatComposerNoticeTone, string[]> = {
  primary: [
    'border-primary-200/70 bg-primary-50/90 text-primary-700',
    'dark:border-primary-800/60 dark:bg-primary-950/85 dark:text-primary-200',
  ],
  neutral: [
    'border-neutral-200/80 bg-neutral-50/90 text-neutral-700',
    'dark:border-neutral-700/70 dark:bg-neutral-900/85 dark:text-neutral-200',
  ],
  warning: [
    'border-orange-200/80 bg-orange-50/90 text-orange-700',
    'dark:border-orange-800/60 dark:bg-orange-950/85 dark:text-orange-200',
  ],
}

const toneIconClasses: Record<ChatComposerNoticeTone, string> = {
  primary: 'text-primary-500 dark:text-primary-300',
  neutral: 'text-neutral-500 dark:text-neutral-400',
  warning: 'text-orange-500 dark:text-orange-300',
}

const toneFocusClasses: Record<ChatComposerNoticeTone, string> = {
  primary: 'focus-visible:outline-primary-500',
  neutral: 'focus-visible:outline-neutral-500',
  warning: 'focus-visible:outline-orange-500',
}

const toneDismissHoverClasses: Record<ChatComposerNoticeTone, string> = {
  primary: 'hover:bg-primary-500/10',
  neutral: 'hover:bg-neutral-500/10',
  warning: 'hover:bg-orange-500/10',
}
</script>

<template>
  <Transition name="fade">
    <div
      v-if="props.visible"
      role="status"
      aria-live="polite"
      :data-testid="props.noticeTestId"
      :class="[
        'flex items-center justify-between gap-2 rounded-full border px-3 py-1.5 text-xs shadow-sm backdrop-blur-md',
        ...toneSurfaceClasses[props.tone],
      ]"
    >
      <span :class="['flex min-w-0 items-center gap-1.5 font-medium']">
        <span
          v-if="props.icon"
          aria-hidden="true"
          :class="[props.icon, 'size-3.5 shrink-0', toneIconClasses[props.tone]]"
        />
        <span :class="['truncate tabular-nums']">
          {{ props.message }}
        </span>
      </span>
      <span
        v-if="props.actionLabel || props.dismissible"
        :class="['flex shrink-0 items-center gap-1.5']"
      >
        <button
          v-if="props.actionLabel"
          type="button"
          :data-testid="props.actionTestId"
          :class="[
            'cursor-pointer rounded-full px-1.5 py-0.5 text-[11px] font-normal opacity-80 transition-opacity hover:opacity-100',
            'focus-visible:outline-2',
            toneFocusClasses[props.tone],
          ]"
          @click="emit('action')"
        >
          {{ props.actionLabel }}
        </button>
        <button
          v-if="props.dismissible"
          type="button"
          :data-testid="props.dismissTestId"
          :aria-label="props.dismissLabel"
          :title="props.dismissLabel"
          :class="[
            'flex size-5 cursor-pointer items-center justify-center rounded-full opacity-70 transition-opacity hover:opacity-100',
            'focus-visible:outline-2',
            toneFocusClasses[props.tone],
            toneDismissHoverClasses[props.tone],
          ]"
          @click="emit('dismiss')"
        >
          <span aria-hidden="true" :class="['i-solar:close-circle-outline size-3.5']" />
        </button>
      </span>
    </div>
  </Transition>
</template>
