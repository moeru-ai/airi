<script setup lang="ts">
import type { Component } from 'vue'

import type { BubblePart, BubblePartPlace } from '../../../../libs/bubble-cards'
import type { ToolCallRerunRequest } from '../../../../stores/tool-call-rerun'
import type { ChatAssistantMessage, ChatHistoryItem, ChatSlices, ChatSlicesText, ChatSlicesToolCallResult } from '../../../../types/chat'
import type { ChatHistoryReplyPayload } from '../reply'
import type { ApprovalCall } from './approval-tools'
import type { ChatSliceEntry } from './tool-call-group'
import type { ChatToolCallRendererRegistry, ChatToolCallWidgetRegistry } from './tool-call-renderer'

import { translateMetadata } from '@proj-airi/i18n'
import { isStageCapacitor, isStageWeb } from '@proj-airi/stage-shared'
import { getActivePinia } from 'pinia'
import { computed, toRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import ChatApprovalCard from './approval-card.vue'
import ChatBubblePart from './bubble-part.vue'
import ChatReplyQuote from './reply-quote.vue'
import ResponseCitations from './response-citations.vue'
import ChatResponsePart from './response-part.vue'
import ChatToolCallGroup from './tool-call-group.vue'

import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useAiriCardStore } from '../../../../stores/modules/airi-card'
import { useSpeechStore } from '../../../../stores/modules/speech'
import { useProviderConfigStore } from '../../../../stores/providers/config'
import { approvalOutcomeOf, approvalStates, askApproval } from '../../../../tools/approval'
import { MarkdownRenderer } from '../../../markdown'
import { chatBubbleCards, replyPartOf } from '../bubble-cards'
import { useBubbleGrowth } from '../composables/use-bubble-growth'
import { splitTextImages } from '../text-images'
import { getChatHistoryItemCopyText } from '../utils'
import { ChatActionMenu } from './action-menu'
import { builtinApprovalTools } from './approval-tools'
import { groupToolCallSlices } from './tool-call-group'
import { createToolCallResultLookup, resolveToolCallBlockState } from './tool-call-results'
import { builtinToolCallWidgets } from './tool-call-widgets'

const props = withDefaults(defineProps<{
  /** A reply of the history, or the reply that streams now. The card state of its tool calls is keyed by its id. */
  message: ChatAssistantMessage & { id?: string }
  label: string
  replyTarget?: ChatHistoryReplyPayload
  canReply?: boolean
  canReplay?: boolean
  scrollContainer?: HTMLElement | null
  showPlaceholder?: boolean
  /** The reply is still being written. */
  streaming?: boolean
  variant?: 'desktop' | 'mobile'
  /** How the bubble paints its background; see `ChatHistory`'s `surface`. */
  surface?: 'translucent' | 'opaque'
  toolCallRenderers?: ChatToolCallRendererRegistry
  /** Widgets that show tool results inside the unfolded rows of a tool call group. They add to the built-in widgets. */
  toolCallWidgets?: ChatToolCallWidgetRegistry
  /**
   * What an app shows under a group of tool calls, such as the approvals that its Host asks for these calls. It gets
   * `toolCallIds`, the ids of the calls in the group. It follows the group with no gap, so it can keep an empty box
   * there, and it sets the space above what it shows.
   */
  toolCallAddon?: Component
  canDelete?: boolean
  /** Whether the tool call groups offer to run a call again. */
  canRerun?: boolean
  /** Conversation id of this reply, forwarded to tool card generation. */
  sessionId?: string
}>(), {
  canReply: false,
  canReplay: true,
  canDelete: true,
  canRerun: true,
  showPlaceholder: false,
  streaming: false,
  variant: 'desktop',
  surface: 'translucent',
  toolCallRenderers: () => ({}),
  toolCallWidgets: () => ({}),
})

const emit = defineEmits<{
  (e: 'copy'): void
  (e: 'delete'): void
  (e: 'reply'): void
  (e: 'replay'): void
  (e: 'toolCallRerun', payload: ToolCallRerunRequest): void
}>()

const { t } = useI18n()

const resolvedSlices = computed<ChatSlices[]>(() => {
  if (props.message.slices?.length) {
    return props.message.slices
  }

  if (typeof props.message.content === 'string' && props.message.content.trim()) {
    return [{ type: 'text', text: props.message.content } satisfies ChatSlicesText]
  }

  if (Array.isArray(props.message.content)) {
    const textPart = props.message.content.find(part => 'type' in part && part.type === 'text') as { text?: string } | undefined
    if (textPart?.text)
      return [{ type: 'text', text: textPart.text } satisfies ChatSlicesText]
  }

  return []
})

const toolResultBySlice = computed(() => {
  return createToolCallResultLookup(resolvedSlices.value, props.message.tool_results)
})

function getToolCallResult(sliceIndex: number): ChatSlicesToolCallResult | undefined {
  return toolResultBySlice.value.get(sliceIndex)
}

const invocationBySlice = computed(() => {
  const invocations = props.message.generationTranscript?.rounds.flatMap(round => round.toolInvocations)
  const occurrences = new Map<string, number>()
  const ids = new Map<number, string>()
  for (const [index, slice] of resolvedSlices.value.entries()) {
    if (slice.type !== 'tool-call')
      continue
    const callId = slice.toolCall.toolCallId
    const occurrence = occurrences.get(callId) ?? 0
    occurrences.set(callId, occurrence + 1)
    const invocation = invocations?.filter(call => call.callId === callId)[occurrence]
    if (invocation)
      ids.set(index, invocation.id)
  }
  return ids
})

/**
 * Triggering workflow: ChatToolCallGroup `toolCallRerun` -> emitToolCallRerun
 * -> ChatHistory `toolCallRerun` -> executeToolCallRerun in the owning runtime.
 */
function emitToolCallRerun(sliceIndex: number, payload: ToolCallRerunRequest) {
  const invocationId = invocationBySlice.value.get(sliceIndex)
  emit('toolCallRerun', invocationId === undefined ? payload : { ...payload, invocationId })
}

const toolCallWidgets = computed<ChatToolCallWidgetRegistry>(() => ({ ...builtinToolCallWidgets, ...props.toolCallWidgets }))

const approvalTools = new Set(Object.keys(builtinApprovalTools))

/** The reply waits for the owner on an approval card, and goes on only after the decision. */
const waitsForOwner = computed(() => props.streaming && resolvedSlices.value.some(slice => slice.type === 'tool-call' && approvalStates.get(slice.toolCall.toolCallId)?.status === 'waiting'))

// The approval tools that the model writes a call of now: calls that it started and that did not join yet, and joined
// calls whose tool did not send its request yet. Until the approval card can show, the reply says that it goes on.
const writtenApprovals = computed(() => [
  ...(props.message.pendingCalls ?? []),
  ...resolvedSlices.value.flatMap((slice, sliceIndex) => slice.type === 'tool-call'
    && !getToolCallResult(sliceIndex)
    && !approvalGroupOf(slice.toolCall.toolCallId, undefined)
    ? [slice.toolCall.toolName]
    : []),
].filter(name => approvalTools.has(name)))

// The model writes a card, questions, or a recipe for this reply now. Until they arrive, the reply says so, so it never
// looks empty.
// A reply that waits for the owner says so with the shield of the approval card, and no spinner.
const pendingLabel = computed(() => {
  if (!props.streaming)
    return undefined
  if (waitsForOwner.value)
    return t('stage.chat.reply-approval.waiting')
  const kind = props.message.pendingContent
  if (kind) {
    // A card names its own waiting text. A kind whose cards name none says that a card is on its way.
    const pendingKey = chatBubbleCards.stackOf(kind).find(card => card.pendingKey)?.pendingKey
    return pendingKey ? translateMetadata(t, pendingKey) : t('stage.chat.reply-card.drawing')
  }
  const callKey = writtenApprovals.value.map(name => builtinApprovalTools[name].pendingKey).find(Boolean)
  return callKey ? translateMetadata(t, callKey) : undefined
})

// A call with its own renderer shows by itself. Every other call joins a group with the calls next to it.
// A call that asks the owner to allow a change shows as an approval card, in every chat.

/**
 * Whether a call of an approval tool shows as a card. A call that runs or waits does, once its tool sends the request.
 * A call whose result is no approval, such as a request that does not fit, a tool error, or an older result, shows as
 * a row of its tool call group.
 */
function showsApproval(toolName: string, sliceIndex: number) {
  if (!approvalTools.has(toolName))
    return false
  const result = getToolCallResult(sliceIndex)
  if (!result)
    return true
  const outcome = approvalOutcomeOf(result.result)
  return outcome !== undefined && outcome.status !== 'problems'
}

/** The card of a call: its kind and its batch, from its result, or else from what the window that runs it says. */
function approvalGroupOf(toolCallId: string, result: unknown) {
  const outcome = approvalOutcomeOf(result)
  const source = outcome && outcome.status !== 'problems' ? outcome : approvalStates.get(toolCallId)
  return source ? `${source.request.kind}:${source.batch}` : undefined
}

type AssistantEntry = ChatSliceEntry | { kind: 'approval', key: string, group: string, requestKind: string, subject?: string, calls: ApprovalCall[] }

/** What the request of a call changes, for example a recipe. It stays from one version of the request to the next. */
function subjectOf(call: ApprovalCall) {
  const outcome = approvalOutcomeOf(call.result)
  if (outcome && 'request' in outcome)
    return outcome.request.subject
  return approvalStates.get(call.toolCallId)?.request.subject
}

/** Whether the owner asked for changes on a call instead of a yes or a no. */
function askedForChanges(call: ApprovalCall) {
  const outcome = approvalOutcomeOf(call.result)
  if (outcome)
    return outcome.status === 'changes'
  const state = approvalStates.get(call.toolCallId)
  return state?.status === 'settled' && Boolean(state.decision?.feedback)
}

/**
 * The slices in the order they show. The calls of one kind in one batch, for example the share calls of one model step,
 * join one card at the place of their first call. So the owner decides once for each kind and step.
 */
const sliceEntries = computed<AssistantEntry[]>(() => {
  const entries: AssistantEntry[] = []
  for (const entry of groupToolCallSlices(resolvedSlices.value, (toolName, sliceIndex) => showsApproval(toolName, sliceIndex) || Boolean(props.toolCallRenderers[toolName]))) {
    if (entry.kind !== 'slice' || entry.slice.type !== 'tool-call' || !showsApproval(entry.slice.toolCall.toolName, entry.sliceIndex)) {
      entries.push(entry)
      continue
    }
    const { toolCall } = entry.slice
    const result = getToolCallResult(entry.sliceIndex)?.result
    // A call shows nothing until its tool sends the request.
    const group = approvalGroupOf(toolCall.toolCallId, result)
    if (!group)
      continue
    const call: ApprovalCall = { toolCallId: toolCall.toolCallId, toolName: toolCall.toolName, result }
    const card = entries.find(other => other.kind === 'approval' && other.group === group)
    if (card?.kind === 'approval')
      card.calls.push(call)
    else
      entries.push({ kind: 'approval', key: `approval-${toolCall.toolCallId}`, group, requestKind: group.slice(0, group.lastIndexOf(':')), subject: subjectOf(call), calls: [call] })
  }
  // A card that the owner asked to change gives way to the next version: a later card of the same kind and subject.
  // A proposal of another recipe keeps its own card. Until the next version comes, the card says that the changes went
  // to the model.
  return entries.filter((entry, index) => entry.kind !== 'approval'
    || !entry.calls.every(askedForChanges)
    || !entries.slice(index + 1).some(later => later.kind === 'approval' && later.requestKind === entry.requestKind && later.subject === entry.subject))
})

// A card can show before the window that runs its calls told this window about them, for example in a window that
// opened while the calls wait.
watch(() => resolvedSlices.value.flatMap((slice, sliceIndex) => slice.type === 'tool-call'
  && approvalTools.has(slice.toolCall.toolName)
  && !getToolCallResult(sliceIndex)
  && !approvalStates.has(slice.toolCall.toolCallId)
  ? [slice.toolCall.toolCallId]
  : []).join('\n'), (ids) => {
  for (const id of ids.split('\n').filter(Boolean))
    askApproval(id)
}, { immediate: true })

const showLoader = computed(() => props.showPlaceholder && resolvedSlices.value.length === 0)

interface PlacedPart {
  part: BubblePart
  place: BubblePartPlace
}

/** The parts of the reply by slice index. */
const partsBySlice = computed(() => {
  const parts = new Map<number, PlacedPart>()
  for (const [index, slice] of resolvedSlices.value.entries()) {
    const part = replyPartOf(slice, index)
    if (part)
      parts.set(index, { part, place: { messageId: props.message.id, partId: part.id } })
  }
  return parts
})

/**
 * The text slices of the reply, cut at the images that stand on their own lines. Each image becomes a part of the kind
 * `image`, so the image card of the card table draws it, with its viewer, as it draws every other image of the chat.
 */
const textSegments = computed(() => {
  const segments = new Map<number, Array<{ type: 'text', text: string } | { type: 'image', placed: PlacedPart }>>()
  for (const [index, slice] of resolvedSlices.value.entries()) {
    if (slice.type !== 'text')
      continue
    segments.set(index, splitTextImages(slice.text).map((segment, position) => segment.type === 'text'
      ? segment
      : {
          type: 'image' as const,
          placed: {
            part: { id: `slice:${index}:image:${position}`, kind: 'image', data: { src: segment.src, ...(segment.alt ? { title: segment.alt } : {}) }, text: segment.alt || segment.src },
            place: { messageId: props.message.id, partId: `slice:${index}:image:${position}` },
          },
        }))
  }
  return segments
})

/** Whether the cards of a kind put its parts at the end of the reply. */
function goesLast(kind: string) {
  return chatBubbleCards.stackOf(kind).some(card => card.last)
}

/** A part that shows at its place in the reply. */
function inlinePartOf(sliceIndex: number) {
  const placed = partsBySlice.value.get(sliceIndex)
  return placed && goesLast(placed.part.kind) ? undefined : placed
}

// Some parts close a reply wherever the model called for them, for example the answers that it offers, so they follow
// the text that asks.
const lastParts = computed(() => [...partsBySlice.value.values()].filter(placed => goesLast(placed.part.kind)))
const spacingClasses = computed(() => props.variant === 'mobile' ? 'px-2 py-2 text-sm' : 'px-3 py-3')
const surfaceClasses = computed(() => {
  if (props.surface === 'opaque')
    return 'bg-primary-50 shadow-md dark:bg-primary-950'

  return props.variant === 'mobile'
    ? 'bg-primary-50/60 backdrop-blur-xl dark:bg-primary-950/60'
    : 'bg-primary-50/80 dark:bg-primary-950/75'
})

// A reply that streams grows in bursts. The edges of its bubble follow the content and reveal it, and a new reply opens
// from its start corner.
useBubbleGrowth({
  bubble: useTemplateRef<HTMLElement>('bubble'),
  content: useTemplateRef<HTMLElement>('bubble-content'),
  growing: toRef(() => props.streaming),
  opensEmpty: () => showLoader.value,
})
const copyText = computed(() => getChatHistoryItemCopyText(props.message as ChatHistoryItem))
const isSpeechAvailable = computed(() => {
  const pinia = getActivePinia()
  if (!pinia)
    return false

  try {
    const speechStore = useSpeechStore(pinia)
    if (!speechStore.enabled)
      return false

    const chatSession = useChatSessionStore(pinia)
    const cardStore = useAiriCardStore(pinia)

    const activeSessionId = chatSession.activeSessionId
    const [characterId] = activeSessionId ? chatSession.characterMembersOf(activeSessionId) : []
    const targetCharacterId = characterId ?? cardStore.activeCardId
    const providerId = targetCharacterId
      ? cardStore.getModules(targetCharacterId).speech?.provider
      : speechStore.activeSpeechProvider
    if (!providerId || providerId === 'speech-noop' || providerId === 'official-provider-speech-streaming')
      return false
    if (providerId === 'openai-compatible-audio-speech') {
      const providerConfig = useProviderConfigStore(pinia).getProviderConfig(providerId)
      if (providerConfig?.streamAudio !== false && providerConfig?.streamPcm === true)
        return false
    }
    return true
  }
  catch {
    return false
  }
})
</script>

<template>
  <div :class="['mr-12 flex font-cute ph-no-capture [container-type:inline-size]']">
    <ChatActionMenu
      :copy-text="copyText"
      :can-reply="canReply"
      :can-replay="canReplay && isSpeechAvailable && !streaming && !showPlaceholder && !!copyText.trim()"
      :can-delete="canDelete && !showPlaceholder"
      :press-feedback-enabled="variant === 'mobile'"
      @copy="emit('copy')"
      @delete="emit('delete')"
      @reply="emit('reply')"
      @replay="emit('replay')"
    >
      <template #default>
        <div
          ref="bubble"
          :class="[
            'chat-message-item-container',
            'rounded-xl <sm:h-fit',
            'shadow-sm shadow-primary-200/50 dark:shadow-none',
            surfaceClasses,
            (isStageWeb() || isStageCapacitor()) && props.variant === 'mobile' ? 'select-none sm:select-auto' : '',
          ]"
        >
          <!-- The content takes the width that the row allows, whatever width the bubble has while its edge moves. -->
          <div ref="bubble-content" :class="['w-max max-w-[100cqw] min-w-20 flex flex-col gap-2', spacingClasses]">
            <ChatReplyQuote v-if="replyTarget" :target="replyTarget" />
            <ChatResponsePart
              v-if="message.categorization"
              :message="message"
              :variant="variant"
            />
            <div :class="['<sm:hidden']">
              <span :class="['text-sm font-normal', 'text-black/60 dark:text-white/65']">{{ label }}</span>
            </div>
            <div v-if="resolvedSlices.length > 0 || pendingLabel" :class="['flex flex-col gap-2 break-words', 'text-primary-700 dark:text-primary-100']">
              <template v-for="entry in sliceEntries" :key="entry.kind === 'slice' ? entry.sliceIndex : `group-${entry.key}`">
                <div v-if="entry.kind === 'tool-group'" :class="['flex flex-col']">
                  <ChatToolCallGroup
                    :items="entry.items"
                    :result-of="getToolCallResult"
                    :receipt-owner="message"
                    :widgets="toolCallWidgets"
                    :streaming="streaming"
                    :interrupted="message.interrupted"
                    :message-id="message.id"
                    :session-id="sessionId"
                    :can-rerun="canRerun"
                    @tool-call-rerun="emitToolCallRerun"
                  />
                  <component :is="props.toolCallAddon" v-if="props.toolCallAddon" :tool-call-ids="entry.items.map(item => item.toolCall.toolCallId)" />
                </div>
                <ChatApprovalCard v-else-if="entry.kind === 'approval'" :calls="entry.calls" />
                <component
                  :is="props.toolCallRenderers[entry.slice.toolCall.toolName]"
                  v-else-if="entry.slice.type === 'tool-call'"
                  :tool-call-id="entry.slice.toolCall.toolCallId"
                  :tool-name="entry.slice.toolCall.toolName"
                  :args="entry.slice.toolCall.args"
                  :state="resolveToolCallBlockState(getToolCallResult(entry.sliceIndex))"
                  :result="getToolCallResult(entry.sliceIndex)?.result"
                  @tool-call-rerun="emitToolCallRerun(entry.sliceIndex, $event)"
                />
                <template v-else-if="entry.slice.type === 'text'">
                  <template v-for="(segment, position) in textSegments.get(entry.sliceIndex)" :key="position">
                    <MarkdownRenderer v-if="segment.type === 'text'" :content="segment.text" :streaming="streaming" />
                    <ChatBubblePart v-else v-bind="segment.placed" />
                  </template>
                </template>
                <ChatBubblePart v-else-if="inlinePartOf(entry.sliceIndex)" v-bind="inlinePartOf(entry.sliceIndex)!" in-reply :streaming="streaming" />
              </template>
              <ChatBubblePart v-for="placed in lastParts" :key="placed.part.id" v-bind="placed" in-reply :streaming="streaming" />
              <div v-if="pendingLabel" :class="['flex items-center gap-1.5 text-[11px]', 'text-neutral-500 dark:text-neutral-400']" aria-live="polite">
                <span :class="[waitsForOwner ? 'i-tabler:shield' : 'i-svg-spinners:ring-resize', 'text-xs', 'text-primary-500 dark:text-primary-300']" aria-hidden="true" />
                <span>{{ pendingLabel }}</span>
              </div>
            </div>
            <ResponseCitations v-if="message.citations?.length" :citations="message.citations" />
            <div v-if="!resolvedSlices.length && showLoader && !pendingLabel" :class="['i-eos-icons:three-dots-loading']" />
          </div>
        </div>
      </template>
    </ChatActionMenu>
  </div>
</template>
