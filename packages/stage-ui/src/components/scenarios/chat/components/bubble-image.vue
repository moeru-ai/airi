<script setup lang="ts">
import type { BubbleImageData } from '../bubble-cards'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useChatAssetUrls } from '../../../../composables/use-chat-asset-urls'
import { bubbleAssets, useBubbleCardContext } from '../../../../libs/bubble-cards'
import { useJournalPreviewStore } from '../../../../stores/journal-preview'

/**
 * The image card of the chat: an image that the owner sent, and an image that a tool made. A click opens the image
 * viewer of the chat.
 */
const props = defineProps<{
  data: BubbleImageData
}>()

const { t } = useI18n()
const { asset } = useBubbleCardContext()
const preview = useJournalPreviewStore()

const noSources: readonly string[] = Object.freeze([])
/** A reference to a file of this device resolves through its owner. Any other source is a chat asset or a URL. */
const referenced = computed(() => Boolean(props.data.src && bubbleAssets.handles(props.data.src)))
const assetUrls = useChatAssetUrls(() => props.data.src && !referenced.value ? [props.data.src] : noSources)
/** A file of this device shows while its owner holds it. A sent image shows once its asset loads. */
const url = computed(() => referenced.value ? asset(props.data.src!) : assetUrls.value[0])
const thumbnail = computed(() => props.data.thumbnail)

function reveal(event: Event) {
  const image = event.currentTarget
  if (!(image instanceof HTMLImageElement))
    return
  void image.decode().catch(() => undefined).then(() => {
    image.dataset.loaded = ''
  })
}

function open() {
  if (url.value)
    preview.openImagePreview({ title: props.data.title ?? '', url: url.value })
}
</script>

<template>
  <figure v-if="thumbnail || url" :class="['m-0 max-w-full flex flex-col gap-1.5']">
    <button
      type="button"
      :disabled="!url"
      :aria-label="t('stage.chat.images.view-full')"
      :style="thumbnail && { aspectRatio: `${thumbnail.width} / ${thumbnail.height}`, width: `min(${thumbnail.width}px, ${16 * thumbnail.width / thumbnail.height}rem)`, backgroundImage: `url(${thumbnail.url})` }"
      :class="[
        'group relative block w-fit max-h-64 max-w-full overflow-hidden rounded-xl p-0 outline-none',
        'focus-visible:ring-2 focus-visible:ring-primary-400/60',
        url ? 'cursor-zoom-in' : 'cursor-default',
        thumbnail && 'bg-cover bg-center bg-no-repeat',
      ]"
      @click="open"
    >
      <img
        v-if="url"
        :key="url"
        :src="url"
        :alt="t('stage.chat.images.description')"
        :class="[
          thumbnail
            ? ['block size-full object-contain transition-opacity duration-200 ease-out motion-reduce:transition-none', 'opacity-0 data-[loaded]:opacity-100']
            : 'block max-h-64 max-w-full object-contain',
        ]"
        @load="thumbnail && reveal($event)"
      >
      <span
        v-if="url"
        :class="[
          'absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] text-white',
          'bg-black/45 opacity-0 transition-opacity duration-200 group-hover:opacity-100 group-focus-visible:opacity-100',
        ]"
      >
        <span :class="['i-mingcute:zoom-in-line']" aria-hidden="true" />
        {{ t('stage.chat.images.view-full') }}
      </span>
    </button>
    <figcaption v-if="data.title" :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">
      {{ data.title }}
    </figcaption>
  </figure>
</template>
