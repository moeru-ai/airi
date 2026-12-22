<script setup lang="ts">
import type { ChatHistoryItem } from '../../../../types/chat'

import { terminalNoticeSchema } from '@proj-airi/stage-shared/terminal-approval'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import * as v from 'valibot'

import HitPill from './hit-pill.vue'
import ChatNoticeTaskCard from './notice-task-card.vue'
import ChatNoticeTerminalCard from './notice-terminal-card.vue'

import { extractMessageText } from '../../../../libs/chat-sync'
import { backgroundTaskNameOf, readBackgroundTaskNotice } from '../../../../stores/chat/background-task-notice'
import { cardNoticeNameOf } from '../../../../stores/chat/card-runtime'

/**
 * A stored notice, for example a finished background task. The owner did not write it, so it shows as a pill in the
 * middle with its text folded. A Terminal notice and a background task notice unfold into a card, which is the panel.
 */
const props = withDefaults(defineProps<{
  message: Extract<ChatHistoryItem, { role: 'user' }>
  /** How the notice paints its background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
}>(), {
  surface: 'translucent',
})

const { t } = useI18n()

const resultLabels = {
  executed: () => t('settings.pages.modules.mcp-server.terminal.result.executed'),
  failed: () => t('settings.pages.modules.mcp-server.terminal.result.failed'),
  unknown: () => t('settings.pages.modules.mcp-server.terminal.result.unknown'),
  rejected: () => t('settings.pages.modules.mcp-server.terminal.result.rejected'),
  cancelled: () => t('settings.pages.modules.mcp-server.terminal.result.cancelled'),
  expired: () => t('settings.pages.modules.mcp-server.terminal.result.expired'),
}

// A background task and a card name their recipe in their source. Other sources show as they are.
const taskName = computed(() => props.message.notice ? backgroundTaskNameOf(props.message.notice.source) : undefined)
const cardName = computed(() => props.message.notice ? cardNoticeNameOf(props.message.notice.source) : undefined)
const sourceName = computed(() => taskName.value ?? cardName.value ?? props.message.notice?.source ?? '')
const text = computed(() => extractMessageText(props.message))
const terminal = computed(() => {
  if (props.message.notice?.source !== 'airi:terminal-settlement')
    return undefined
  try {
    const result = v.safeParse(terminalNoticeSchema, JSON.parse(text.value.slice(text.value.lastIndexOf('\n') + 1)))
    return result.success ? result.output : undefined
  }
  catch {
    return undefined
  }
})
/** The outcome and the report of a background task. A text in another format shows whole as its report. */
const task = computed(() => taskName.value === undefined ? undefined : readBackgroundTaskNotice(taskName.value, text.value) ?? { ok: undefined, report: text.value })
const label = computed(() => {
  if (terminal.value)
    return resultLabels[terminal.value.status]()
  // A card reports from its place in the chat, at once. Its pill names the card, so it does not read as a background run.
  if (cardName.value !== undefined)
    return t('stage.chat.notice.card', { name: cardName.value })
  return t('stage.chat.notice.label', { name: sourceName.value })
})
</script>

<template>
  <HitPill :class="['py-1']" align="center" :icons="['i-mingcute:notification-fill']" :surface="props.surface" :framed="!terminal && !task">
    <template #label>
      {{ label }}
    </template>
    <!-- A notice without text has nothing to unfold. -->
    <template v-if="text" #default>
      <ChatNoticeTerminalCard v-if="terminal" :notice="terminal" :raw="text" />
      <ChatNoticeTaskCard v-else-if="task" :name="sourceName" :ok="task.ok" :report="task.report" :raw="text" />
      <!-- The framed panel is the only surface of a text notice. -->
      <p v-else :class="['m-0 px-2.5 py-2 text-xs', 'whitespace-pre-wrap break-words']">
        {{ text }}
      </p>
    </template>
  </HitPill>
</template>
