<script setup lang="ts">
import type { VNodeChild } from 'vue'

import { Collapsible } from '@proj-airi/ui'
import { useId } from 'vue'

import { useCardView } from '../view-state'
import { DrawnNode } from './drawn-node'

/**
 * Details that stay closed under their label until the owner opens them. The closed details leave the page, so the
 * button names them as its controlled element only while they are open.
 */
const props = defineProps<{
  label: string
  content: VNodeChild
}>()

const id = useId()
const open = useCardView(`fold:${props.label}`, false)
</script>

<template>
  <Collapsible v-model="open">
    <template #trigger="{ visible, setVisible }">
      <button
        type="button"
        :aria-expanded="visible"
        :aria-controls="visible ? id : undefined"
        :class="[
          'w-full flex items-center gap-1.5 rounded-lg px-1 py-1 text-left text-xs outline-none',
          'text-neutral-600 transition-colors duration-150 hover:text-primary-600',
          'dark:text-neutral-300 dark:hover:text-primary-300',
          'focus-visible:ring-2 focus-visible:ring-primary-400/60',
        ]"
        @click="setVisible(!visible)"
      >
        <span
          aria-hidden="true"
          :class="['i-tabler:chevron-right', 'shrink-0 text-sm transition-transform duration-200 motion-reduce:transition-none', visible ? 'rotate-90' : '']"
        />
        <span :class="['min-w-0 flex-1']">{{ props.label }}</span>
      </button>
    </template>
    <div :id="id" :class="['pt-1']">
      <DrawnNode :node="props.content" />
    </div>
  </Collapsible>
</template>
