<script setup lang="ts">
import { DrawerContent, DrawerHandle, DrawerOverlay, DrawerPortal, DrawerRoot, DrawerTitle, DrawerTrigger } from 'vaul-vue'
import { watch } from 'vue'

const props = withDefaults(defineProps<{
  /** Names the dialog for both the visible heading and assistive technology. */
  title: string
  /** Hides the visible heading but keeps the accessible dialog name. @default false */
  hideTitle?: boolean
  /** Sets the minimum drawer height while content can still expand to the shared maximum. @default 'content' */
  minimumHeight?: 'content' | 'half'
  /** Dims the backdrop behind the drawer. @default true */
  overlayDim?: boolean
  /** Blurs the backdrop behind the drawer. @default false */
  overlayBlur?: boolean
  /** Skips open and close animations when true. @default false */
  instantOpen?: boolean
  /** Scales the background viewport while the drawer is open. @default false */
  scaleBackground?: boolean
  /** Extra classes merged onto the drawer content surface. */
  contentClass?: string | string[]
  /** Optional test id on the drawer content element. */
  contentTestId?: string
}>(), {
  minimumHeight: 'content',
  hideTitle: false,
  overlayDim: true,
  overlayBlur: false,
  instantOpen: false,
  scaleBackground: false,
  contentClass: undefined,
  contentTestId: undefined,
})

const emit = defineEmits<{
  /** Fires after dismissal completes, so a consumer can open another modal. */
  afterClose: []
  /** Cancel when focus will move directly into another modal. */
  closeAutoFocus: [event: Event]
  /** Lets the consumer choose the initial focus target. */
  openAutoFocus: [event: Event]
}>()

const open = defineModel<boolean>({ default: false })

// Vaul can emit a closed animation event during initialization. Only a real
// open-to-closed transition completes dismissal; reopening cancels that handoff.
let closing = false
watch(open, (value, previous) => {
  closing = !value && previous
}, { flush: 'sync' })

function finishAnimation(value: boolean) {
  if (value || open.value || !closing)
    return
  closing = false
  emit('afterClose')
}
</script>

<template>
  <!-- Only the handle owns drag gestures; menu actions and scrolling keep native pointer behavior. -->
  <DrawerRoot v-model:open="open" handle-only :should-scale-background="props.scaleBackground" @animation-end="finishAnimation">
    <DrawerTrigger v-if="$slots.trigger" as-child>
      <slot name="trigger" />
    </DrawerTrigger>
    <DrawerPortal>
      <DrawerOverlay
        :style="props.instantOpen ? { animation: 'none', transition: 'none' } : undefined"
        :class="[
          'fixed inset-0 z-[9999]',
          props.overlayDim ? 'bg-black/35' : 'bg-transparent',
          props.overlayBlur ? 'backdrop-blur-sm' : '',
        ]"
      />
      <DrawerContent
        :aria-describedby="undefined"
        :data-testid="props.contentTestId"
        :data-vaul-animate="props.instantOpen ? 'false' : undefined"
        :class="[
          'pointer-events-auto fixed inset-x-0 bottom-0 z-[9999] mx-auto max-w-lg',
          'max-h-[90dvh] flex flex-col overflow-hidden! rounded-t-[32px] outline-none shadow-xl',
          'bg-neutral-50 text-neutral-900 dark:bg-neutral-900 dark:text-neutral-100',
          'pb-[max(1rem,env(safe-area-inset-bottom))]',
          'motion-reduce:animate-none motion-reduce:transition-none',
          props.minimumHeight === 'half' ? 'min-h-[50dvh]' : undefined,
          props.contentClass,
        ]"
        @close-auto-focus="emit('closeAutoFocus', $event)"
        @open-auto-focus="emit('openAutoFocus', $event)"
      >
        <div :class="['shrink-0 px-5 pt-4']">
          <DrawerHandle :class="['mb-3 bg-neutral-300 dark:bg-neutral-600']" />
          <div :class="[props.hideTitle ? 'contents' : 'mb-5 pt-2']">
            <DrawerTitle :class="[props.hideTitle ? 'sr-only' : 'text-xl font-semibold tracking-tight']">
              {{ props.title }}
            </DrawerTitle>
          </div>
        </div>
        <!--
          The vertical padding is the room a focus or hover ring needs. Scrolling clips
          at the padding box, and a control sitting first or last in the slot draws its
          ring outside its own border.
        -->
        <div :class="['min-h-0 flex flex-1 flex-col overflow-y-auto overscroll-contain px-5 py-1']">
          <slot />
        </div>
      </DrawerContent>
    </DrawerPortal>
  </DrawerRoot>
</template>
