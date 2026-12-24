<script setup lang="ts">
import { ref } from 'vue'

import MarkdownRenderer from './markdown-renderer.vue'

const markdownContent = ref(`
# Sample Markdown
This is a sample markdown content with a code block.
`)
</script>

<template>
  <Story
    title="MarkdownRenderer"
    group="widgets"
  >
    <Variant
      id="markdown-renderer"
      title="MarkdownRenderer"
    >
      <MarkdownRenderer :content="markdownContent" />
    </Variant>
  </Story>
</template>
