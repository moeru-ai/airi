<script setup lang="ts">
import type { Component } from '../../../stores/resources'

import { Progress } from '@proj-airi/ui'

const props = defineProps<{
  component: Component
}>()
</script>

<template>
  <div class="flex flex-col gap-2">
    <div
      v-for="file in Array.from(props.component.files.values())"
      :key="file.filename"
      :class="[
        'max-w-full',
        'flex flex-col gap-1',
        'sm:gap-2',
      ]"
    >
      <div
        :class="[
          'grid grid-cols-[85%_15%] justify-between',
          'text-xs text-neutral-600',
          'sm:text-sm',
          'dark:text-neutral-400',
        ]"
      >
        <div class="flex items-center gap-1">
          <div v-if="file.progress < 100" class="i-svg-spinners:pulse-ring" />
          <div v-else class="i-solar:check-circle-bold-duotone text-green-600 dark:text-green-400" />
          <div
            :class="[
              'inline-block flex-1',
              'overflow-hidden',
              'text-ellipsis whitespace-nowrap text-nowrap font-mono',
            ]"
          >
            {{ file.filename }}
          </div>
        </div>
        <div class="text-right">
          {{ file.progress.toFixed(2) }}%
        </div>
      </div>
      <Progress
        :progress="file.progress"
        bar-class="bg-primary-300 dark:bg-primary-300/50"
      />
    </div>
  </div>
</template>
