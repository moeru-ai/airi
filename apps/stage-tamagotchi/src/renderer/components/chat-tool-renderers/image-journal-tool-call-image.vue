<script setup lang="ts">
import { useBackgroundStore } from '@proj-airi/stage-ui/stores/background'
import { computed } from 'vue'

import ToolCallScreenshot from './tool-call-screenshot.vue'

// The reply view gets every prop of the details view. The others are no attributes of the image.
defineOptions({ inheritAttrs: false })

/** The image that an image journal call made, in the reply, with its title. The details of the call stay in its row. */
const props = defineProps<{
  entryId: string
  title: string
}>()

const backgroundStore = useBackgroundStore()
const url = computed(() => backgroundStore.getBackgroundUrl(props.entryId))
</script>

<template>
  <figure v-if="url" :class="['m-0 flex flex-col gap-1.5']">
    <ToolCallScreenshot :url="url" :title="props.title" />
    <figcaption :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
      {{ props.title }}
    </figcaption>
  </figure>
</template>
