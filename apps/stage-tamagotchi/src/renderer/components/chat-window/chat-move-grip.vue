<script setup lang="ts">
import type { TooltipContentProps } from 'reka-ui'

import { dockItemColorClasses, Tooltip } from '@proj-airi/ui'
import { useI18n } from 'vue-i18n'

/**
 * The grip that moves the floating chat. The host passes the pointer and keyboard listeners, which go to the button,
 * because the host owns the drag of the window.
 */
defineOptions({ inheritAttrs: false })

const props = defineProps<{
  /**
   * - `island`: a circle at the end of the window island, a large `Dock`, as big as its buttons. Only a circle follows
   *   the round end of the island.
   * - `dock`: a narrow capsule of a small `Dock`.
   *
   * Both sit in a `Dock`, which draws their hover background and overlaps them with the buttons beside them.
   */
  variant: 'island' | 'dock'
  /** Lies across a `Dock` that stands up. */
  vertical?: boolean
  tooltipSide: TooltipContentProps['side']
}>()

const { t } = useI18n()
</script>

<template>
  <Tooltip :label="t('tamagotchi.stage.chat-window.move')" :side="props.tooltipSide" :variant="props.variant === 'island' ? 'blurry' : undefined">
    <button
      v-bind="$attrs"
      type="button"
      data-dock-item="icon"
      :aria-label="t('tamagotchi.stage.chat-window.move')"
      :class="[
        'shrink-0 cursor-grab touch-none flex items-center justify-center rounded-full outline-none transition-colors',
        'focus-visible:outline focus-visible:outline-2 focus-visible:outline-primary-300',
        'focus-visible:outline-offset-2',
        props.variant === 'island' ? 'size-10' : props.vertical ? 'h-5 w-7' : 'h-7 w-5',
        dockItemColorClasses('blurry'),
      ]"
    >
      <!-- The dots of the island are one step quieter than its icons, as the grip of the Controls Island. -->
      <div
        :class="props.variant === 'island'
          ? 'i-mingcute:dots-vertical-fill size-4 text-neutral-400/70 dark:text-neutral-400'
          : ['i-ph:dots-six-vertical-bold size-4', props.vertical ? 'rotate-90' : '']"
      />
    </button>
  </Tooltip>
</template>
