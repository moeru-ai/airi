<script setup lang="ts">
import { BasicButton, IconButton, TransitionVertical } from '@proj-airi/ui'
import { RouterLink } from 'vue-router'

export type ChatComposerNoticeTone = 'primary' | 'neutral' | 'warning'

const props = withDefaults(defineProps<{
  visible?: boolean
  tone?: ChatComposerNoticeTone
  icon?: string
  message: string
  to?: string
  clickable?: boolean
  actionLabel?: string
  actionTestId?: string
  dismissible?: boolean
  dismissLabel?: string
  dismissTestId?: string
  noticeTestId?: string
}>(), {
  visible: true,
  tone: 'primary',
  clickable: false,
  dismissible: true,
})

const emit = defineEmits<{
  open: []
  action: []
  dismiss: []
}>()

const toneSurfaceClasses: Record<ChatComposerNoticeTone, string[]> = {
  primary: [
    'bg-primary-50/90 text-primary-700',
    'dark:bg-primary-950/85 dark:text-primary-200',
  ],
  neutral: [
    'bg-neutral-100/85 text-neutral-700',
    'dark:bg-neutral-800/85 dark:text-neutral-200',
  ],
  warning: [
    'bg-orange-50/90 text-orange-700',
    'dark:bg-orange-950/85 dark:text-orange-200',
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
  <TransitionVertical>
    <div
      v-if="props.visible"
      role="status"
      aria-live="polite"
      :data-testid="props.noticeTestId"
      :class="[
        'mb-1 flex items-center justify-between gap-2 rounded-full px-3 py-1.5 text-xs shadow-sm backdrop-blur-md',
        ...toneSurfaceClasses[props.tone],
      ]"
    >
      <RouterLink
        v-if="props.to"
        :to="props.to"
        :class="[
          'flex min-w-0 items-center gap-1.5 rounded-full font-medium text-inherit no-underline',
          'hover:underline hover:underline-offset-2',
          'focus-visible:outline-2',
          toneFocusClasses[props.tone],
        ]"
      >
        <span
          v-if="props.icon"
          aria-hidden="true"
          :class="[props.icon, 'size-3.5 shrink-0', toneIconClasses[props.tone]]"
        />
        <span :class="['truncate tabular-nums']">
          {{ props.message }}
        </span>
      </RouterLink>
      <BasicButton
        v-else-if="props.clickable"
        size="unset"
        :class="[
          'min-w-0 rounded-full px-0! py-0! text-xs font-medium text-inherit',
          'hover:underline hover:underline-offset-2',
          'focus-visible:outline-2',
          toneFocusClasses[props.tone],
        ]"
        @click="emit('open')"
      >
        <span :class="['flex min-w-0 items-center gap-1.5']">
          <span
            v-if="props.icon"
            aria-hidden="true"
            :class="[props.icon, 'size-3.5 shrink-0', toneIconClasses[props.tone]]"
          />
          <span :class="['truncate tabular-nums']">
            {{ props.message }}
          </span>
        </span>
      </BasicButton>
      <span v-else :class="['flex min-w-0 items-center gap-1.5 font-medium']">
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
        <BasicButton
          v-if="props.actionLabel"
          size="unset"
          :label="props.actionLabel"
          :data-testid="props.actionTestId"
          :class="[
            'rounded-full px-1.5 py-0.5 text-[11px] font-normal opacity-80 transition-opacity hover:opacity-100',
            'focus-visible:outline-2',
            toneFocusClasses[props.tone],
          ]"
          @click="emit('action')"
        />
        <IconButton
          v-if="props.dismissible"
          :data-testid="props.dismissTestId"
          :aria-label="props.dismissLabel"
          :title="props.dismissLabel"
          :class="[
            'size-5 rounded-full opacity-70 transition-opacity hover:opacity-100',
            'focus-visible:outline-2',
            toneFocusClasses[props.tone],
            toneDismissHoverClasses[props.tone],
          ]"
          @click="emit('dismiss')"
        >
          <span aria-hidden="true" :class="['i-solar:close-circle-outline size-3.5']" />
        </IconButton>
      </span>
    </div>
  </TransitionVertical>
</template>
