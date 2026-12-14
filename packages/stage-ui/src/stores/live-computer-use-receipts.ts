import type { ChatDelivery } from '@proj-airi/stage-shared/chat-request'

import type { ChatAssistantMessage, ChatHistoryItem, ChatSlicesToolCall, ChatSlicesToolCallResult, ChatStreamEventContext, ToolAttributionContext } from '../types/chat'

import { cloneDeep, isEqual } from 'es-toolkit'
import { computed, shallowReactive, shallowRef, toRaw, watch } from 'vue'

import * as v from 'valibot'

import { replicaRevisionOf } from '../libs/pinia/replicated-chat-history'
import { parseToolImageDescription } from './ai/chat-llm/tool-images'

type Reply = ChatAssistantMessage & { id?: string }
type Attribution = ToolAttributionContext & { toolCallId?: string }
type DeliveryCall = ChatDelivery['calls'][number]
type History = readonly ChatHistoryItem[] | undefined
type CallOwners = Map<number, WeakSet<object>>

// Keep proof outside Pinia. A lookup tracks the exact local reply and never proposes a new session snapshot.
const stamps = shallowReactive(new WeakMap<Reply, {
  delivery: ChatDelivery
  active: { value: boolean }
  owners: CallOwners
}>())

// xsAI sends either the whole envelope as text, or metadata after the image. The projection can only veto a private receipt.
const projection = v.pipe(v.string(), v.parseJson(), v.object({
  dispatchOutcome: v.literal('response_received'),
  isError: v.optional(v.literal(false)),
  structuredContent: v.object({
    status: v.literal('executed'),
    doNotReplay: v.optional(v.literal(false)),
    modelDecision: v.object({ kind: v.literal('model_decision'), toolName: v.literal('computer_act') }),
    authorization: v.object({ kind: v.literal('authorization'), source: v.literal('host'), status: v.literal('granted') }),
    execution: v.object({ kind: v.literal('execution'), executionId: v.string(), status: v.literal('delivered'), dispatch: v.literal('accepted'), doNotReplay: v.literal(false) }),
    businessVerification: v.object({ kind: v.literal('business_verification'), executionId: v.string(), status: v.literal('not_run') }),
    backendResult: v.optional(v.object({
      performed: v.optional(v.literal(true)),
      timedOut: v.optional(v.literal(false)),
      postActionCapture: v.optional(v.object({ doNotReplay: v.optional(v.literal(false)) })),
    })),
  }),
}))

function slotOf(reply: Reply, callId: string, executionId: string, hasImage: boolean) {
  if (reply.interrupted || reply.generationTranscript?.status !== 'completed' || reply.generationTranscript.rounds.some(round => !round.modelCall || round.projectionIssues.length))
    return
  const calls = reply.slices.filter(slice => slice.type === 'tool-call' && slice.toolCall.toolCallId === callId)
  const [slice] = calls
  const results = reply.tool_results.filter(row => row.id === callId)
  const [result] = results
  const invocations = reply.generationTranscript.rounds.flatMap(round => round.toolInvocations)
  const matches = invocations.filter(call => call.callId === callId)
  const [invocation] = matches
  if (calls.length !== 1 || slice?.type !== 'tool-call' || slice.toolCall.toolName !== 'computer_act'
    || reply.slices.some(row => row.type === 'tool-call-result' && row.id === callId)
    || results.length !== 1 || result?.isError || !result?.result || Array.isArray(result.result) !== hasImage
    || matches.length !== 1 || invocation?.name !== 'computer_act' || !invocation.id?.trim()
    || invocations.filter(call => call.id === invocation.id).length !== 1 || invocation.execution.status !== 'succeeded') {
    return
  }
  const { output } = invocation.execution
  const recorded = output.at(-1)
  if (invocation.arguments !== slice.toolCall.args || recorded?.type !== 'text')
    return
  const owners: object[] = [invocation, slice.toolCall, result, output]
  if (typeof result.result === 'string') {
    if (output.length !== 1 || result.result !== recorded.text)
      return
  }
  else {
    // The vision adapter replaces the PNG just before the metadata. Neither form grants delivery by itself.
    const image = result.result.at(-2)
    if (image?.type !== 'image_url' && (image?.type !== 'text' || !parseToolImageDescription(image.text)))
      return
    if (result.result.length !== output.length || !result.result.every((part, index) => {
      const item = output[index]
      if (part.type === 'image_url')
        return item?.type === 'image' && part.image_url.url === item.url
      return part.type === 'text' && item?.type === 'text' && part.text === item.text
    })) {
      return
    }
    owners.push(result.result)
  }
  const parsed = v.safeParse(projection, recorded.text)
  if (!parsed.success || parsed.output.structuredContent.execution.executionId !== executionId
    || parsed.output.structuredContent.businessVerification.executionId !== executionId) {
    return
  }
  const refs = reply.generationTranscript.rounds.flatMap(round => round.content).filter(part => part.type === 'tool' && part.invocationId === invocation.id)
  if (refs.length !== 1)
    return
  return { index: reply.slices.indexOf(slice), invocationId: invocation.id, owners }
}

function replyOf(history: History, id: string) {
  const matches = history?.filter(row => row.id === id)
  if (!matches?.length)
    return
  return matches.length === 1 && matches[0]?.role === 'assistant' && !matches[0].interrupted ? matches[0] : null
}

function stamp(reply: Reply, delivery: ChatDelivery, active: { value: boolean }) {
  if (reply.generationTranscript?.id !== delivery.turnId || reply.id !== delivery.replyId)
    return
  const owners: CallOwners = new Map()
  for (const call of delivery.calls) {
    const slot = slotOf(reply, call.callId, call.executionId, call.hasImage)
    if (slot?.index !== call.index || slot.invocationId !== call.invocationId || owners.has(call.index))
      return
    owners.set(call.index, new WeakSet(slot.owners.map(owner => toRaw(owner))))
  }
  if (owners.size) {
    stamps.set(toRaw(reply), { delivery, active, owners })
    return owners
  }
}

function matchesCall(reply: Reply, binding: DeliveryCall, owners: CallOwners) {
  const slot = slotOf(reply, binding.callId, binding.executionId, binding.hasImage)
  return slot?.index === binding.index && slot.invocationId === binding.invocationId
    && slot.owners.every(owner => owners.get(binding.index)?.has(toRaw(owner)))
}

/** A serialized receipt cannot prove delivery. Recheck the current call, its result and the original local objects. */
export function hasLiveInputDelivery(reply: Reply, index: number, call: ChatSlicesToolCall['toolCall'], result?: ChatSlicesToolCallResult): boolean {
  const proof = stamps.get(toRaw(reply))
  if (!proof?.active.value || proof.delivery.replyId !== reply.id || proof.delivery.turnId !== reply.generationTranscript?.id)
    return false
  const binding = proof.delivery.calls.find(item => item.index === index)
  const slice = reply.slices[index]
  if (!binding || slice?.type !== 'tool-call' || toRaw(slice.toolCall) !== toRaw(call)
    || !result || result.isError || result.id !== binding.callId
    || toRaw(reply.tool_results.find(row => row.id === binding.callId)?.result) !== toRaw(result.result)) {
    return false
  }
  return matchesCall(reply, binding, proof.owners)
}

/** Stage owns the live receipt. Followers retain it only while their live reply stays intact. */
export function createLiveComputerUseReceipts(revoke?: (requestId: string) => void) {
  const sessions = new Map<string, {
    turnId: string
    sourceId: string
    requestId: string
    active: { value: boolean }
    attempts: Map<string, 'pending' | 'ambiguous' | { executionId: string, hasImage: boolean }>
    sealed: boolean
    delivery?: ChatDelivery
    stopWatching?: () => void
  }>()
  const followers = new Map<string, { requestId: string, stop: () => void }>()

  function clear(sessionId: string) {
    const old = sessions.get(sessionId)
    sessions.delete(sessionId)
    if (old) {
      old.active.value = false
      old.stopWatching?.()
      // Main can already have sent the receipt to followers while Stage still awaits the reply.
      if (old.delivery)
        revoke?.(old.requestId)
    }
  }

  function forget(requestId?: string) {
    for (const [sessionId, follower] of followers) {
      if (!requestId || follower.requestId === requestId) {
        follower.stop()
        followers.delete(sessionId)
      }
    }
  }

  function reset() {
    for (const id of sessions.keys())
      clear(id)
    forget()
  }

  function follow(delivery: ChatDelivery, history: () => History) {
    const { sessionId, requestId, replyId } = delivery
    const previous = followers.get(sessionId)
    if (previous?.requestId === requestId)
      return
    previous?.stop()

    const active = shallowRef(true)
    const row = computed(() => replyOf(history(), replyId))
    let replica: { reply: Reply, revision: number, owners: CallOwners } | undefined
    let original: Reply | undefined
    function bindReplica(reply: ReturnType<typeof replyOf>) {
      // Eventa can arrive before the first Pinia snapshot that contains the reply.
      if (reply === undefined && !replica)
        return
      const revision = reply && replicaRevisionOf(history(), reply)
      if (!reply || typeof revision !== 'number' || (original && !isEqual(toRaw(reply), original))) {
        forget(requestId)
        return
      }
      if (replica && toRaw(reply) === toRaw(replica.reply)) {
        if (!delivery.calls.every(call => matchesCall(reply, call, replica!.owners)))
          forget(requestId)
        return
      }

      // Only a newer copy from Pinia can replace a live row. History does not create a receipt.
      const owners = (!replica || revision > replica.revision) && stamp(reply, delivery, active)
      if (!owners) {
        forget(requestId)
        return
      }
      if (replica)
        stamps.delete(toRaw(replica.reply))
      original ??= cloneDeep(toRaw(reply))
      replica = { reply, revision, owners }
    }

    const stop = watch(row, bindReplica, { deep: true, flush: 'sync' })
    followers.set(sessionId, { requestId, stop: () => {
      active.value = false
      stop()
    } })
    bindReplica(row.value)
  }

  function begin(context: ChatStreamEventContext, requestId: string) {
    const { sessionId, turnId, message } = context
    clear(sessionId)
    if (!message.id?.trim() || !sessionId.trim() || !turnId?.trim() || !requestId.trim())
      return
    // Keep the last few concurrently visible sessions, not a history index.
    if (sessions.size >= 16)
      clear(sessions.keys().next().value!)
    sessions.set(sessionId, { turnId, sourceId: message.id, requestId, active: shallowRef(false), attempts: new Map(), sealed: false })
  }

  function reserve(requestId: string | undefined, attribution: Attribution | undefined) {
    const session = attribution && sessions.get(attribution.sessionId)
    const callId = attribution?.toolCallId
    if (!session || !callId?.trim() || session.turnId !== attribution?.turnId || session.requestId !== requestId || session.sealed)
      return
    if (session.attempts.has(callId)) {
      session.attempts.set(callId, 'ambiguous')
      return
    }
    session.attempts.set(callId, 'pending')
    return (executionId: string, hasImage: boolean) => {
      if (executionId.trim() && !session.sealed && session.attempts.get(callId) === 'pending')
        session.attempts.set(callId, { executionId, hasImage })
    }
  }

  function bind(requestId: string, context: ChatStreamEventContext, reply: Reply, history: () => History) {
    const session = sessions.get(context.sessionId)
    if (!session || session.sealed || session.requestId !== requestId || session.turnId !== context.turnId || session.sourceId !== context.message.id)
      return
    session.sealed = true
    const stored = reply.id && replyOf(history(), reply.id)
    // Chat commits a shallow copy. A replacement from storage or another window cannot originate a receipt.
    if (!stored || !reply.id || reply.interrupted || reply.generationTranscript?.id !== context.turnId
      || toRaw(stored.generationTranscript) !== toRaw(reply.generationTranscript)
      || toRaw(stored.slices) !== toRaw(reply.slices) || toRaw(stored.tool_results) !== toRaw(reply.tool_results)) {
      return
    }

    const calls: DeliveryCall[] = []
    for (const [callId, state] of session.attempts) {
      if (typeof state === 'string')
        continue
      const slot = slotOf(stored, callId, state.executionId, state.hasImage)
      if (slot)
        calls.push({ callId, ...state, index: slot.index, invocationId: slot.invocationId })
    }
    const delivery = { sessionId: context.sessionId, requestId, turnId: session.turnId, replyId: reply.id, calls }
    const owners = stamp(stored, delivery, session.active)
    if (!owners)
      return
    session.delivery = delivery
    const original = cloneDeep(toRaw(stored))
    const row = computed(() => replyOf(history(), delivery.replyId))
    // Revoke a replaced reply at the source. Its identical serialized contents cannot keep the receipt alive.
    session.stopWatching = watch(row, (current) => {
      if (!current || toRaw(current) !== toRaw(stored) || !isEqual(toRaw(current), original)
        || !calls.every(call => matchesCall(current, call, owners))) {
        clear(context.sessionId)
      }
    }, { deep: true, flush: 'sync' })
  }

  function end(sessionId: string, requestId: string, finished: boolean) {
    const session = sessions.get(sessionId)
    if (!session || session.requestId !== requestId)
      return
    if (!finished || !session.sealed) {
      clear(sessionId)
      return
    }
    session.attempts.clear()
    return session.delivery
  }

  function confirm(delivery: ChatDelivery) {
    const session = sessions.get(delivery.sessionId)
    if (session?.delivery === delivery)
      session.active.value = true
  }

  return { begin, bind, clear, confirm, end, follow, forget, reserve, reset }
}
