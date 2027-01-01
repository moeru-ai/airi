<script setup lang="ts">
/**
 * The buttons of an approval: allow, and its counterpart. An approval that can change before the owner decides also has
 * a button that asks for changes. The approval card of a reply and the notes of the desktop tools menu show them.
 */
withDefaults(defineProps<{
  approveLabel: string
  rejectLabel: string
  /** The label of the button that allows every later request too. Without it, the button does not show. */
  alwaysLabel?: string
  /** The label of the button that asks for changes. Without it, the button does not show. */
  reviseLabel?: string
  /** Turns off allow only, for example when the owner left every unit out. */
  approveDisabled?: boolean
  disabled?: boolean
  /** The buttons get `<prefix>-approve` and `<prefix>-reject` as their test ids. */
  testIdPrefix?: string
}>(), {
  approveDisabled: false,
  disabled: false,
})

const emit = defineEmits<{
  approve: []
  always: []
  reject: []
  revise: []
}>()
</script>

<template>
  <div :class="['flex flex-wrap items-center gap-2']">
    <button
      type="button"
      :disabled="disabled || approveDisabled"
      :data-testid="testIdPrefix && `${testIdPrefix}-approve`"
      :class="[
        'rounded-md px-2.5 py-1 text-xs font-medium outline-none',
        'bg-primary-500 text-white shadow-sm transition-colors duration-150 hover:bg-primary-600',
        'disabled:cursor-default disabled:opacity-50 disabled:hover:bg-primary-500',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="emit('approve')"
    >
      {{ approveLabel }}
    </button>
    <button
      v-if="alwaysLabel"
      type="button"
      :disabled="disabled || approveDisabled"
      :data-testid="testIdPrefix && `${testIdPrefix}-always`"
      :class="[
        'rounded-md px-2.5 py-1 text-xs outline-none',
        'bg-white text-neutral-800 shadow-sm transition-colors duration-150 hover:bg-neutral-100',
        'dark:bg-neutral-800 dark:text-neutral-100 dark:shadow-none dark:hover:bg-neutral-700',
        'disabled:cursor-default disabled:opacity-50',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="emit('always')"
    >
      {{ alwaysLabel }}
    </button>
    <button
      v-if="reviseLabel"
      type="button"
      :disabled="disabled"
      :data-testid="testIdPrefix && `${testIdPrefix}-revise`"
      :class="[
        'rounded-md px-2.5 py-1 text-xs outline-none',
        'bg-white text-neutral-800 shadow-sm transition-colors duration-150 hover:bg-neutral-100',
        'dark:bg-neutral-800 dark:text-neutral-100 dark:shadow-none dark:hover:bg-neutral-700',
        'disabled:cursor-default disabled:opacity-50',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="emit('revise')"
    >
      {{ reviseLabel }}
    </button>
    <button
      type="button"
      :disabled="disabled"
      :data-testid="testIdPrefix && `${testIdPrefix}-reject`"
      :class="[
        'rounded-md px-2 py-1 text-xs outline-none',
        'transition-colors duration-150',
        'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100',
        'disabled:cursor-default disabled:opacity-50',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
      ]"
      @click="emit('reject')"
    >
      {{ rejectLabel }}
    </button>
  </div>
</template>
