<script setup lang="ts">
import DOMPurify from 'dompurify'

import { ref, watch } from 'vue'

import { withoutPendingMath } from '../../composables/chat-math'
import { useMarkdown } from '../../composables/markdown'

interface Props {
  content: string
  class?: string | string[]
  /** True while the message streams. A formula that is still open is not rendered, so it does not flash as an error. */
  streaming?: boolean
}

const props = defineProps<Props>()

const processedContent = ref('')
const { process, processSync } = useMarkdown()
let processRequestId = 0

async function processRichContent(content: string, requestId: number) {
  try {
    const result = DOMPurify.sanitize(await process(content))
    if (requestId === processRequestId)
      processedContent.value = result
  }
  catch (error) {
    console.warn('Failed to process markdown with syntax highlighting, using fallback:', error)
  }
}

function processContent() {
  const content = props.streaming ? withoutPendingMath(props.content) : props.content
  const requestId = ++processRequestId

  if (!content) {
    processedContent.value = ''
    return
  }

  try {
    processedContent.value = DOMPurify.sanitize(processSync(content))
  }
  catch (error) {
    console.warn('Failed to process markdown:', error)
    processedContent.value = ''
    return
  }

  if (/`{3,}|~{3,}/.test(content))
    void processRichContent(content, requestId)
}

watch(() => [props.content, props.streaming], processContent, { immediate: true })
</script>

<template>
  <div
    :class="props.class"
    class="markdown-content"
    v-html="processedContent"
  />
</template>

<style scoped>
/*
  The global reset removes the browser styles of these elements, so a reply lost its paragraphs, list markers, and
  headings. Sizes follow the font of the host, and fills follow its text color. A host with `prose` brings its own.
*/
.markdown-content:not(.prose) > :deep(* + *) {
  margin-top: 0.75em;
}

.markdown-content:not(.prose) > :deep(* + :is(h1, h2, h3, h4, h5, h6)) {
  margin-top: 1.1em;
}

.markdown-content:not(.prose) > :deep(:is(h1, h2, h3, h4, h5, h6) + *) {
  margin-top: 0.4em;
}

.markdown-content:not(.prose) :deep(:is(h1, h2, h3, h4, h5, h6)) {
  font-weight: 600;
  line-height: 1.4;
}

/*
  NOTICE:
  The stroke makes bold Chinese text visible. ChillRoundM, the Chinese font of the chat, has one weight, and the bold
  that the browser derives from it has 1.12 times the ink of the regular text. This width gives 1.35 times, the ratio of
  a drawn semibold (PingFang SC 600). Remove the stroke when the font gets a bold weight.
*/
.markdown-content:not(.prose) :deep(:is(strong, h1, h2, h3, h4, h5, h6)) {
  -webkit-text-stroke: 0.02em currentColor;
}

.markdown-content:not(.prose) :deep(h1) {
  font-size: 1.25em;
}

.markdown-content:not(.prose) :deep(h2) {
  font-size: 1.15em;
}

.markdown-content:not(.prose) :deep(h3) {
  font-size: 1.05em;
}

.markdown-content:not(.prose) :deep(:is(ul, ol)) {
  padding-inline-start: 1.5em;
}

.markdown-content:not(.prose) :deep(ul) {
  list-style: disc;
}

.markdown-content:not(.prose) :deep(ol) {
  list-style: decimal;
}

.markdown-content:not(.prose) :deep(li::marker) {
  color: color-mix(in srgb, currentColor 60%, transparent);
}

.markdown-content:not(.prose) :deep(:is(li + li, li > :is(ul, ol))) {
  margin-top: 0.25em;
}

.markdown-content:not(.prose) :deep(:is(li, blockquote) > * + :not(ul, ol)) {
  margin-top: 0.5em;
}

.markdown-content:not(.prose) :deep(a) {
  text-decoration: underline;
  text-decoration-color: color-mix(in srgb, currentColor 45%, transparent);
  text-underline-offset: 0.2em;
}

.markdown-content:not(.prose) :deep(a:hover) {
  text-decoration-color: currentColor;
}

.markdown-content:not(.prose) :deep(blockquote) {
  border-radius: 0.5em;
  padding: 0.5em 0.75em;
  background: color-mix(in srgb, currentColor 7%, transparent);
}

.markdown-content:not(.prose) :deep(hr) {
  border-color: color-mix(in srgb, currentColor 20%, transparent);
}

.markdown-content:not(.prose) :deep(:not(pre) > code) {
  border-radius: 0.3em;
  padding: 0.1em 0.35em;
  background: color-mix(in srgb, currentColor 9%, transparent);
}

.markdown-content :deep(pre) {
  overflow-x: auto;
  max-width: 100%;
  border-radius: 6px;
  padding: 1rem;
}

.markdown-content :deep(code) {
  --at-apply: font-mono;
  font-size: 0.875em;
}

.markdown-content :deep(pre code) {
  display: block;
  width: fit-content;
  min-width: 100%;
}

/* Ensure horizontal scrolling for wide code blocks */
.markdown-content :deep(pre.shiki) {
  white-space: pre;
}

/* The highlighter replaces this block a moment later. Its colors are those of the highlighter, so the block does not flash. */
.markdown-content :deep(pre:not(.shiki)) {
  background: #fff;
  color: #24292e;
}

.dark .markdown-content :deep(pre:not(.shiki)) {
  background: #24292e;
  color: #e1e4e8;
}

/* Force Shiki multi-theme output to follow our dark mode */
.dark .markdown-content :deep(.shiki) {
  background: var(--shiki-dark-bg, #0d1117) !important;
  color: var(--shiki-dark, #e6edf3) !important;
}

.dark .markdown-content :deep(.shiki span[style*="--shiki-dark"]) {
  color: var(--shiki-dark, inherit) !important;
}

.dark .markdown-content :deep(.shiki span[style*="--shiki-dark-background"]) {
  background-color: var(--shiki-dark-background, var(--shiki-dark-bg, transparent)) !important;
}
</style>
