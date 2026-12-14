<script setup lang="ts">
import { computed } from 'vue'

import { useChatAssetUrls } from '../../../composables/use-chat-asset-urls'
import { bubbleAssets, useBubbleCardContext } from '../../bubble-cards'

/**
 * A file by its reference. The app picks the view by the type that the name tells: an image draws, a sound and a video
 * play, and any other file shows its name. A card only passes the reference, and the app resolves it.
 */
const props = defineProps<{
  reference: string
  name: string
}>()

/** The views of the app, by the extension of the name. A type that none of them takes shows its name. */
const VIEWS: Record<string, 'image' | 'audio' | 'video'> = {
  png: 'image',
  jpg: 'image',
  jpeg: 'image',
  gif: 'image',
  webp: 'image',
  avif: 'image',
  svg: 'image',
  mp3: 'audio',
  wav: 'audio',
  ogg: 'audio',
  m4a: 'audio',
  flac: 'audio',
  aac: 'audio',
  mp4: 'video',
  webm: 'video',
  mov: 'video',
}

const { asset } = useBubbleCardContext()
/** A reference to a file of this device resolves through its owner. Any other one is a chat asset or a URL. */
const resolvesThroughOwner = computed(() => bubbleAssets.handles(props.reference))
const noReferences: readonly string[] = Object.freeze([])
const chatUrls = useChatAssetUrls(() => resolvesThroughOwner.value ? noReferences : [props.reference])
const url = computed(() => resolvesThroughOwner.value ? asset(props.reference) : chatUrls.value[0])
const view = computed(() => VIEWS[props.name.split('.').pop()?.toLowerCase() ?? ''])
</script>

<template>
  <img
    v-if="view === 'image' && url"
    :src="url"
    :alt="props.name"
    :class="['max-h-48 max-w-full self-start rounded-lg object-contain']"
  >
  <audio v-else-if="view === 'audio' && url" :src="url" controls :aria-label="props.name" :class="['w-full max-w-80 self-start']" />
  <video v-else-if="view === 'video' && url" :src="url" controls :aria-label="props.name" :class="['max-h-64 max-w-full self-start rounded-lg']" />
  <span
    v-else
    :class="['max-w-full self-start inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-xs', 'bg-neutral-100 text-neutral-700 dark:bg-neutral-800 dark:text-neutral-200']"
  >
    <span :class="['i-tabler:file shrink-0 text-sm', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
    <span :class="['min-w-0 truncate']">{{ props.name }}</span>
  </span>
</template>
