<script setup lang="ts">
import { TooltipArrow, TooltipContent, TooltipPortal, TooltipProvider, TooltipRoot, TooltipTrigger } from 'reka-ui'

import { DEFAULT_THEME_COLORS_HUE, useSettings } from '../../stores/settings'

interface Color {
  hex?: string
  name: string
}

defineProps<{
  colors: Color[]
}>()

const settings = useSettings()
</script>

<template>
  <div v-if="colors.length" class="flex gap-2">
    <TooltipProvider v-for="{ hex, name } in colors" :key="hex || 'default'">
      <TooltipRoot>
        <TooltipTrigger
          :class="[
            'size-8',
            'cursor-pointer',
            'rounded-full',
            'bg-primary-500',
            'transition-all duration-250 ease-in-out',
            settings.isColorSelectedForPrimary(hex) ? 'scale-120 md:scale-150 mx-1' : 'hover:scale-110',
          ]"
          :style="hex ? { background: hex } : { '--chromatic-hue': DEFAULT_THEME_COLORS_HUE }"
          @click="settings.applyPrimaryColorFrom(hex)"
        />
        <TooltipPortal>
          <TooltipContent
            :class="[
              'rounded-lg',
              'bg-white shadow-md',
              'px-3 py-1.5',
              'text-sm',
              'dark:bg-neutral-800',
            ]"
          >
            {{ name }}
            <TooltipArrow class="fill-white dark:fill-neutral-800" />
          </TooltipContent>
        </TooltipPortal>
      </TooltipRoot>
    </TooltipProvider>
  </div>
</template>
