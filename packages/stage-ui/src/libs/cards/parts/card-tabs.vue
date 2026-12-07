<script setup lang="ts">
import type { VNodeChild } from 'vue'

import { TabsContent, TabsList, TabsRoot, TabsTrigger } from 'reka-ui'

import { DrawnNode } from './drawn-node'

/**
 * Views of one card under short names, for example today, tomorrow, and this week. One view shows at a time. Reka gives
 * the tabs their keys and their roles.
 */
const props = defineProps<{
  tabs: { label: string, panel: VNodeChild }[]
}>()
</script>

<template>
  <TabsRoot :default-value="0" :class="['flex flex-col gap-2']">
    <!-- The bar is 8px round with 2px padding, so each tab is 6px round. -->
    <TabsList :class="['flex gap-0.5 rounded-lg p-0.5', 'bg-neutral-100 dark:bg-white/6']">
      <TabsTrigger
        v-for="(tab, index) in props.tabs"
        :key="index"
        :value="index"
        :class="[
          'min-w-0 flex-1 truncate rounded-md px-2 py-1 text-xs outline-none',
          'transition-colors duration-150 motion-reduce:transition-none',
          'focus-visible:ring-2 focus-visible:ring-primary-400/60',
          'text-neutral-500 hover:text-neutral-800 dark:text-neutral-400 dark:hover:text-neutral-100',
          'data-[state=active]:bg-white data-[state=active]:font-medium data-[state=active]:text-neutral-900 data-[state=active]:shadow-sm',
          'dark:data-[state=active]:bg-neutral-700 dark:data-[state=active]:text-white',
        ]"
      >
        {{ tab.label }}
      </TabsTrigger>
    </TabsList>
    <TabsContent v-for="(tab, index) in props.tabs" :key="index" :value="index" :class="['outline-none']">
      <DrawnNode :node="tab.panel" />
    </TabsContent>
  </TabsRoot>
</template>
