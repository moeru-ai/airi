<script setup lang="ts">
import type { Citation } from '@proj-airi/core-agent'

import MarkdownRenderer from '../../../markdown/markdown-renderer.vue'
import ResponseCitations from './response-citations.vue'

// The text cites its sources as a web search provider does: a link in parentheses after the sentence. The last site has
// no icon, so it shows its first letter.
const content = [
  'The Moon moves away from the Earth by about 3.8 cm each year. ([en.wikipedia.org](https://en.wikipedia.org/wiki/Moon?utm_source=openai))',
  'Laser ranging measures the distance with reflectors that the Apollo missions left there. ([Lunar Laser Ranging](https://github.com/example/lunar-ranging?utm_source=openai))',
  'Tides slow the rotation of the Earth, so the Moon gains energy. ([example.com](https://example.com/tides?utm_source=openai))',
].join('\n\n')

const citations: Citation[] = [
  { url: 'https://en.wikipedia.org/wiki/Moon?utm_source=openai', title: 'Moon - Wikipedia', startIndex: 0, endIndex: 1 },
  { url: 'https://github.com/example/lunar-ranging?utm_source=openai', title: 'Lunar Laser Ranging data', startIndex: 0, endIndex: 1 },
  { url: 'https://example.com/tides?utm_source=openai', title: 'How tides change the day', startIndex: 0, endIndex: 1 },
  { url: 'https://developer.mozilla.org/', title: 'A source that the text does not link', startIndex: 0, endIndex: 1 },
]
</script>

<template>
  <Story title="Response citations" group="chat" :layout="{ type: 'grid', width: 520 }">
    <Variant id="reply" title="Reply with sources">
      <div :class="['flex flex-col gap-2 rounded-2xl p-4', 'bg-primary-50 text-primary-700 dark:bg-primary-950/40 dark:text-primary-200']">
        <MarkdownRenderer :content="content" :citations="citations" />
        <ResponseCitations :citations="citations" />
      </div>
    </Variant>
  </Story>
</template>
