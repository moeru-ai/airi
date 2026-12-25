<script setup lang="ts">
import { Collapsible } from '@proj-airi/ui'

withDefaults(defineProps<{
  title?: string
  icon?: string
  innerClass?: string
  expand?: boolean
}>(), {
  expand: true,
})
</script>

<template>
  <Collapsible :default="expand">
    <template #trigger="slotProps">
      <button
        :class="[
          'w-full',
          'flex items-center justify-between',
          'rounded-lg outline-none',
          'bg-neutral-100',
          'px-2 py-1',
          'text-sm text-neutral-600',
          'transition-all duration-250 ease-in-out',
          'dark:bg-neutral-800 dark:text-neutral-400 dark:hover-bg-neutral-700',
          'hover-bg-neutral-200',
          'sm:text-base',
        ]"
        @click="slotProps.setVisible(!slotProps.visible)"
      >
        <slot name="title">
          <div
            :class="[
              'flex items-center gap-1.5',
              'text-xs',
              '2xl:text-sm',
            ]"
          >
            <div
              v-if="icon"
              :class="[
                icon,
                'size-4',
              ]"
            />
            {{ title }}
          </div>
        </slot>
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
        'grid items-center gap-1',
        'p-1',
        innerClass,
      ]"
    >
      <slot />
    </div>
  </Collapsible>
</template>
