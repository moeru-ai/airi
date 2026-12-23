<script setup lang="ts">
import type { DialogProps } from './dialog.vue'

import { breakpointsTailwind, useBreakpoints } from '@vueuse/core'
import { computed } from 'vue'

import BottomDrawer from './bottom-drawer.vue'
import Dialog from './dialog.vue'

export interface ResponsiveDialogProps extends DialogProps {
  /**
   * Forces a single surface or switches automatically at the `md` breakpoint.
   * @default 'responsive'
   */
  presentation?: 'responsive' | 'dialog' | 'drawer'
  /** Minimum height of the mobile bottom drawer. @default 'content' */
  drawerMinimumHeight?: 'content' | 'half'
  /** Scales the background viewport while the mobile bottom drawer is open. @default false */
  drawerScaleBackground?: boolean
}

const props = withDefaults(defineProps<ResponsiveDialogProps>(), {
  hideTitle: true,
  size: '2xl',
  surface: 'default',
  padding: true,
  overlayDim: true,
  overlayBlur: true,
  instantOpen: false,
  lazyPortal: false,
  contentClass: undefined,
  contentTestId: undefined,
  presentation: 'responsive',
  drawerMinimumHeight: 'content',
  drawerScaleBackground: false,
})

const emit = defineEmits<{
  /** Fires after drawer dismissal completes, so a caller can open the next modal. */
  afterClose: []
  /** Cancel when focus will move directly into another modal. */
  closeAutoFocus: [event: Event]
  /** Lets the consumer choose the initial focus target. */
  openAutoFocus: [event: Event]
}>()

const open = defineModel<boolean>({ default: false })
const breakpoints = useBreakpoints(breakpointsTailwind)
const isDesktop = breakpoints.greaterOrEqual('md')

const useDialog = computed(() => {
  if (props.presentation === 'dialog')
    return true
  if (props.presentation === 'drawer')
    return false
  return isDesktop.value
})
</script>

<template>
  <Dialog
    v-if="useDialog"
    v-model="open"
    :title="props.title"
    :hide-title="props.hideTitle"
    :size="props.size"
    :surface="props.surface"
    :padding="props.padding"
    :overlay-dim="props.overlayDim"
    :overlay-blur="props.overlayBlur"
    :instant-open="props.instantOpen"
    :lazy-portal="props.lazyPortal"
    :content-class="props.contentClass"
    :content-test-id="props.contentTestId"
    @close-auto-focus="emit('closeAutoFocus', $event)"
    @open-auto-focus="emit('openAutoFocus', $event)"
  >
    <template v-if="$slots.trigger" #trigger>
      <slot name="trigger" />
    </template>
    <slot />
  </Dialog>
  <BottomDrawer
    v-else
    v-model="open"
    :title="props.title"
    :hide-title="props.hideTitle"
    :minimum-height="props.drawerMinimumHeight"
    :overlay-dim="props.overlayDim"
    :overlay-blur="props.overlayBlur"
    :instant-open="props.instantOpen"
    :scale-background="props.drawerScaleBackground"
    :content-class="props.contentClass"
    :content-test-id="props.contentTestId"
    @after-close="emit('afterClose')"
    @close-auto-focus="emit('closeAutoFocus', $event)"
    @open-auto-focus="emit('openAutoFocus', $event)"
  >
    <template v-if="$slots.trigger" #trigger>
      <slot name="trigger" />
    </template>
    <slot />
  </BottomDrawer>
</template>
