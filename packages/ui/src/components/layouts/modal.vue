<script setup lang="ts">
import { DialogClose, DialogContent, DialogDescription, DialogOverlay, DialogPortal, DialogRoot, DialogTitle } from 'reka-ui'
import { watch } from 'vue'

import IconButton from '../misc/icon-button.vue'

// Attributes such as `data-testid` belong on the card, not on the root, which renders no element.
defineOptions({ inheritAttrs: false })

/**
 * A centered dialog for desktop: a dimmed, blurred backdrop, a glass card, a header with a title and a close button,
 * a body, and an optional footer.
 *
 * Use when:
 * - A temporary task or a reading view must take focus on a wide screen, for example announcements.
 *
 * Do not use when:
 * - The screen is narrow. Use `BottomDrawer` there.
 *
 * The caller owns opening: bind `v-model:open` from any control. The caller sizes the card with `contentClass`,
 * because a reading view and a short form need different widths and heights.
 */
const props = withDefaults(defineProps<{
  /** The visible heading. It also names the dialog for assistive technology. */
  title: string
  /** A short line under the title. It also describes the dialog for assistive technology. */
  description?: string
  /** An Iconify class shown before the title. */
  icon?: string
  /** The accessible name of the close button, in the user's language. */
  closeLabel: string
  /** Size classes for the card. They replace the default width and maximum height. */
  contentClass?: string | string[]
  /** Adds a faint primary tint to the top-left corner of the card. @default false */
  accent?: boolean
}>(), {
  description: undefined,
  icon: undefined,
  contentClass: undefined,
  accent: false,
})

const emit = defineEmits<{
  /** The close finished, with or without an exit animation. A caller can open the next surface now. */
  afterClose: []
}>()

const open = defineModel<boolean>('open', { default: false })

// The caller opens the dialog from any control, without a Reka trigger, so the dialog remembers what had focus and
// gives it back on close. A keyboard user then continues from the control that opened it.
let returnTarget: HTMLElement | null = null
watch(open, (value) => {
  if (!value || typeof document === 'undefined')
    return
  const active = document.activeElement
  returnTarget = active instanceof HTMLElement && active !== document.body ? active : null
}, { flush: 'sync' })

// Reka moves focus once the content has left, after the exit animation or at once with reduced motion.
// That moment is the end of the close, so `afterClose` fires here exactly once.
function handleCloseAutoFocus(event: Event) {
  if (returnTarget?.isConnected) {
    event.preventDefault()
    returnTarget.focus()
  }
  returnTarget = null
  emit('afterClose')
}
</script>

<template>
  <DialogRoot v-model:open="open">
    <DialogPortal>
      <DialogOverlay
        :class="[
          'fixed inset-0 z-[9999] bg-black/40 backdrop-blur-sm',
          'data-[state=closed]:animate-fadeOut data-[state=open]:animate-fadeIn motion-reduce:animate-none',
        ]"
      />
      <DialogContent
        v-bind="{ ...$attrs, ...(props.description ? {} : { 'aria-describedby': undefined }) }"
        :class="[
          'fixed left-1/2 top-1/2 z-[9999] -translate-x-1/2 -translate-y-1/2',
          'flex flex-col overflow-hidden rounded-[24px] outline-none',
          'bg-white/88 text-neutral-900 shadow-[0_24px_64px_rgba(15,23,42,0.16)] ring-1 ring-white/75 backdrop-blur-2xl',
          'dark:bg-neutral-900/86 dark:text-neutral-100 dark:shadow-[0_24px_64px_rgba(0,0,0,0.55)] dark:ring-white/10',
          'data-[state=closed]:animate-contentHide data-[state=open]:animate-contentShow motion-reduce:animate-none',
          props.contentClass ?? 'max-h-[calc(100dvh-4rem)] w-[min(580px,calc(100vw-3rem))]',
        ]"
        @close-auto-focus="handleCloseAutoFocus"
      >
        <div
          v-if="props.accent"
          aria-hidden="true"
          :class="[
            'pointer-events-none absolute inset-0',
            'bg-gradient-to-br from-primary-300/14 via-transparent to-transparent',
            'dark:from-primary-500/12',
          ]"
        />
        <header
          :class="[
            'relative z-1 flex shrink-0 items-center justify-between gap-4 px-6 py-4',
            'bg-neutral-950/[0.025] dark:bg-white/[0.03]',
          ]"
        >
          <div :class="['min-w-0 flex flex-col gap-0.5']">
            <div :class="['flex items-center gap-2.5']">
              <span v-if="props.icon" aria-hidden="true" :class="[props.icon, 'size-5 shrink-0 text-primary-500 dark:text-primary-400']" />
              <DialogTitle :class="['truncate text-base font-semibold tracking-tight text-neutral-900 dark:text-neutral-50']">
                {{ props.title }}
              </DialogTitle>
            </div>
            <DialogDescription v-if="props.description" :class="['text-sm text-neutral-500 dark:text-neutral-400']">
              {{ props.description }}
            </DialogDescription>
          </div>
          <DialogClose as-child>
            <IconButton
              :aria-label="props.closeLabel"
              :title="props.closeLabel"
              :class="[
                'size-8 shrink-0 rounded-full',
                'bg-neutral-900/5 text-neutral-500 hover:bg-neutral-900/10 hover:text-neutral-900',
                'dark:bg-white/8 dark:text-neutral-400 dark:hover:bg-white/14 dark:hover:text-white',
                'focus-visible:outline-2 focus-visible:outline-primary-500',
              ]"
            >
              <span aria-hidden="true" :class="['i-solar:close-circle-linear size-5']" />
            </IconButton>
          </DialogClose>
        </header>
        <div :class="['relative z-1 min-h-0 flex flex-1 flex-col overflow-hidden']">
          <slot />
        </div>
        <footer
          v-if="$slots.footer"
          :class="['relative z-1 flex shrink-0 items-center justify-end gap-2 px-6 py-4']"
        >
          <slot name="footer" />
        </footer>
      </DialogContent>
    </DialogPortal>
  </DialogRoot>
</template>
