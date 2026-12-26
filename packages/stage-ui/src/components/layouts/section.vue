<script setup lang="ts">
import { Collapsible } from '@proj-airi/ui'

withDefaults(defineProps<{
  title: string
  icon: string
  innerClass?: string
  expand?: boolean
  size?: 'sm' | 'md'
}>(), {
  expand: true,
})
</script>

<template>
  <Collapsible :default="expand">
    <template #trigger="slotProps">
      <button
        :aria-expanded="slotProps.visible"
        :class="[
          'w-full',
          'flex items-center justify-between',
          'rounded-lg outline-none',
          'bg-neutral-100',
          'px-3 py-2',
          'text-sm text-neutral-600',
          'transition-all duration-250 ease-in-out',
          'dark:bg-neutral-800 dark:text-neutral-400 dark:hover-bg-neutral-700',
          'hover-bg-neutral-200',
          'sm:px-4 sm:py-3 sm:text-base',
        ]"
        @click="slotProps.setVisible(!slotProps.visible)"
      >
        <div
          :class="[
            'flex items-center gap-1.5',
            size === 'sm' ? 'text-xs 2xl:text-sm' : '',
          ]"
        >
          <div :class="[icon, size === 'sm' ? 'size-4' : 'size-6']" />
          {{ title }}
        </div>
        <div
          :class="[
            'i-solar:alt-arrow-down-linear',
            'transition-transform duration-250',
            { 'rotate-180': slotProps.visible },
          ]"
        />
      </button>
    </template>
    <div
      :class="[
        'grid gap-2',
        innerClass, size === 'sm' ? 'p-2' : 'p-4',
      ]"
    >
      <slot />
    </div>
  </Collapsible>
</template>
