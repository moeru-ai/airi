<script setup lang="ts">
import type { ApprovalGrantMode } from '../../shared/eventa/terminal-approval'

import { useResizeObserver } from '@vueuse/core'
import { computed, ref, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

const props = withDefaults(defineProps<{
  lane: 'terminal' | 'computer_use'
  modelValue: ApprovalGrantMode
  /** The mode whose note waits for the owner. It keeps the hover fill, so the press shows where it landed. */
  pending?: ApprovalGrantMode
  disabled?: boolean
}>(), {
  pending: undefined,
  disabled: false,
})

const emit = defineEmits<{
  select: [mode: ApprovalGrantMode]
}>()

const { t } = useI18n()

const options = computed(() => [
  { value: 'ask' as const, label: t('tamagotchi.stage.chat-window.computer-tools.approval-mode-ask') },
  { value: 'auto' as const, label: t('tamagotchi.stage.chat-window.computer-tools.approval-mode-auto') },
  { value: 'full' as const, label: t('tamagotchi.stage.chat-window.computer-tools.approval-mode-full') },
])

const root = useTemplateRef<HTMLElement>('root')
/** The place of the selected fill. It slides from mode to mode, so a change shows where the mode went. */
const thumb = ref<{ left: number, width: number }>()
/** The first place shows the fill at rest. Later places slide it. */
const slides = ref(false)

function place() {
  const button = root.value?.querySelector<HTMLElement>(`[data-mode="${props.modelValue}"]`)
  if (!button)
    return
  slides.value = thumb.value !== undefined
  thumb.value = { left: button.offsetLeft, width: button.offsetWidth }
}

useResizeObserver(root, place)
watch(() => props.modelValue, place, { flush: 'post' })

function select(mode: ApprovalGrantMode) {
  if (!props.disabled)
    emit('select', mode)
}
</script>

<template>
  <div
    ref="root"
    role="radiogroup"
    :aria-label="lane === 'terminal'
      ? t('tamagotchi.stage.chat-window.computer-tools.approval-command')
      : t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use')"
    :class="['relative flex gap-0.5 rounded-lg bg-neutral-400/6 p-0.5 dark:bg-neutral-950/70']"
  >
    <span
      v-if="thumb"
      aria-hidden="true"
      :style="{ width: `${thumb.width}px`, transform: `translateX(${thumb.left}px)` }"
      :class="[
        'absolute inset-y-0.5 left-0 rounded-md bg-primary-300/50 dark:bg-primary-400/50',
        slides ? 'transition-[transform,width] duration-300 ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none' : '',
      ]"
    />
    <button
      v-for="option in options"
      :key="option.value"
      type="button"
      role="radio"
      :data-mode="option.value"
      :data-testid="`approval-${lane}-${option.value}`"
      :aria-checked="modelValue === option.value"
      :disabled="disabled"
      :class="[
        'relative min-w-0 flex-1 rounded-md px-2 py-1 text-center text-xs font-medium transition-colors duration-200',
        modelValue === option.value
          ? 'text-primary-950 dark:text-primary-50'
          : 'text-neutral-700 dark:text-neutral-200',
        pending === option.value ? 'bg-primary-300/20 dark:bg-primary-400/20' : '',
        disabled
          ? 'cursor-not-allowed opacity-45'
          : modelValue === option.value
            ? 'cursor-default'
            : 'cursor-pointer hover:bg-primary-300/20 dark:hover:bg-primary-400/20',
      ]"
      @click="select(option.value)"
    >
      {{ option.label }}
    </button>
  </div>
</template>
