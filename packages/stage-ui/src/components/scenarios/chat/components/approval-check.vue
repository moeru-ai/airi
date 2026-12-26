<script setup lang="ts">
/**
 * The round check of an approval: a unit that the owner keeps on an approval card, or Remember in the notes of the
 * desktop tools menu. A label in the slot sits after the check. Without one, `labelledby` names the check.
 */
defineProps<{
  checked: boolean
  labelledby?: string
}>()

const emit = defineEmits<{
  toggle: []
}>()
</script>

<template>
  <button
    type="button"
    role="checkbox"
    :aria-checked="checked"
    :aria-labelledby="labelledby"
    :class="['flex items-center gap-2 text-left outline-none', 'focus-visible:ring-2 focus-visible:ring-primary-400/60']"
    @click="emit('toggle')"
  >
    <span
      aria-hidden="true"
      :class="[
        checked ? 'i-tabler:circle-check-filled text-primary-500' : 'i-tabler:circle text-neutral-300 dark:text-neutral-600',
        'shrink-0 text-base',
      ]"
    />
    <slot />
  </button>
</template>
