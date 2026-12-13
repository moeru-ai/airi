import type { ChatAssistantMessage, ChatHistoryItem, ChatSlicesToolCall, ChatSlicesToolCallResult, ChatStreamEventContext, ToolAttributionContext } from '../types/chat'

import { shallowRef, toRaw } from 'vue'

import * as v from 'valibot'

/** Local to the renderer that handled both the Host promise and this generation. No serialized fallback. */
const witness = Symbol('live-computer-act')
type Reply = ChatAssistantMessage & { id?: string }
type Attribution = ToolAttributionContext & { toolCallId?: string }
interface Stamp {
  turnId: string
  replyId: string
  active: { value: boolean }
  slots: Map<number, { callId: string, invocationId: string, executionId: string, hasImage: boolean, token: symbol }>
}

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
  }),
}))

function slotOf(reply: Reply, callId: string, executionId: string, hasImage: boolean) {
  const turn = reply.generationTranscript
  if (reply.interrupted || turn?.status !== 'completed' || turn.rounds.some(round => !round.modelCall || round.projectionIssues.length))
    return
  const calls = reply.slices.filter(slice => slice.type === 'tool-call' && slice.toolCall.toolCallId === callId)
  const [slice] = calls
  const results = reply.tool_results.filter(row => row.id === callId)
  const [result] = results
  const invocations = turn.rounds.flatMap(round => round.toolInvocations)
  const matches = invocations.filter(call => call.callId === callId)
  const [invocation] = matches
  if (calls.length !== 1 || slice?.type !== 'tool-call' || slice.toolCall.toolName !== 'computer_act'
    || reply.slices.some(row => row.type === 'tool-call-result' && row.id === callId)
    || results.length !== 1 || result?.isError || !result?.result || Array.isArray(result.result) !== hasImage
    || matches.length !== 1 || invocation?.name !== 'computer_act' || !invocation.id?.trim()
    || invocations.filter(call => call.id === invocation.id).length !== 1 || invocation.execution.status !== 'succeeded') {
    return
  }
  const output = invocation.execution.output
  const recorded = output.at(-1)
  if (invocation.arguments !== slice.toolCall.args || recorded?.type !== 'text')
    return
  const owners = [invocation, slice.toolCall, result, output] as object[]
  if (typeof result.result === 'string') {
    if (output.length !== 1 || result.result !== recorded.text)
      return
  }
  else {
    const parts = result.result
    if (!parts.some(part => part?.type === 'image_url') || parts.length !== output.length || !parts.every((part, index) => {
      const item = output[index]
      if (part.type === 'image_url')
        return item?.type === 'image' && part.image_url.url === item.url
      return item?.type === 'text' && part.type === 'text' && part.text === item.text
    })) {
      return
    }
    owners.push(parts)
  }
  const parsed = v.safeParse(projection, recorded.text)
  if (!parsed.success || parsed.output.structuredContent.execution.executionId !== executionId
    || parsed.output.structuredContent.businessVerification.executionId !== executionId) {
    return
  }
  const refs = turn.rounds.flatMap(round => round.content).filter(part => part.type === 'tool' && part.invocationId === invocation.id)
  if (refs.length !== 1)
    return
  return { index: reply.slices.indexOf(slice), invocationId: invocation.id, owners }
}

/** The UI never reads a label from model text, image parts or a persisted transcript. */
export function hasLiveInputDelivery(reply: Reply, index: number, call: ChatSlicesToolCall['toolCall'], result?: ChatSlicesToolCallResult): boolean {
  const stamp = (reply as Reply & { [witness]?: Stamp })[witness]
  if (!stamp || !toRaw(stamp).active.value || stamp.replyId !== reply.id || stamp.turnId !== reply.generationTranscript?.id)
    return false
  const binding = stamp.slots.get(index)
  const slice = reply.slices[index]
  if (!binding || slice?.type !== 'tool-call' || toRaw(slice.toolCall) !== toRaw(call)
    || !result || result.isError || result.id !== binding.callId
    || toRaw(reply.tool_results.find(row => row.id === binding.callId)?.result) !== toRaw(result.result)) {
    return false
  }
  const slot = slotOf(reply, binding.callId, binding.executionId, binding.hasImage)
  return slot?.index === index && slot.invocationId === binding.invocationId
    && slot.owners.every(owner => Reflect.get(owner, witness) === binding.token)
}

/** Holds identifiers and one revocation flag per session, never an argument, screenshot, path or message reference. */
export function createLiveComputerUseReceipts() {
  const sessions = new Map<string, {
    turnId: string
    sourceId: string
    requestId: string
    active: { value: boolean }
    attempts: Map<string, 'pending' | 'ambiguous' | { executionId: string, hasImage: boolean }>
    sealed: boolean
  }>()

  function clear(sessionId: string) {
    const old = sessions.get(sessionId)
    if (old)
      old.active.value = false
    sessions.delete(sessionId)
  }

  function reset() {
    for (const id of sessions.keys())
      clear(id)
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

  function bind(requestId: string, context: ChatStreamEventContext, reply: Reply, history: readonly ChatHistoryItem[]) {
    const session = sessions.get(context.sessionId)
    if (!session || session.sealed || session.requestId !== requestId || session.turnId !== context.turnId || session.sourceId !== context.message.id)
      return
    session.sealed = true
    const candidates = history.filter(row => row.id === reply.id)
    const [stored] = candidates
    // Chat commits a shallow copy. Imported, replaced or remotely synchronized arrays are different objects.
    if (stored?.role !== 'assistant' || stored.interrupted || candidates.length !== 1 || !reply.id || reply.interrupted
      || reply.generationTranscript?.id !== context.turnId || toRaw(stored.generationTranscript) !== toRaw(reply.generationTranscript)
      || toRaw(stored.slices) !== toRaw(reply.slices) || toRaw(stored.tool_results) !== toRaw(reply.tool_results)) {
      return
    }

    const stamp: Stamp = { turnId: session.turnId, replyId: reply.id, active: session.active, slots: new Map() }
    for (const [callId, state] of session.attempts) {
      if (typeof state === 'string')
        continue
      const slot = slotOf(stored, callId, state.executionId, state.hasImage)
      if (!slot)
        continue
      const token = Symbol('receipt-slot')
      if (slot.owners.every(owner => Reflect.defineProperty(toRaw(owner), witness, { configurable: true, value: token, writable: true })))
        stamp.slots.set(slot.index, { callId, invocationId: slot.invocationId, executionId: state.executionId, hasImage: state.hasImage, token })
    }
    // The row may already have mounted while Chat awaited persistence. Assign through the reactive proxy.
    if (stamp.slots.size && Reflect.defineProperty(toRaw(stored), witness, { configurable: true, writable: true }))
      Reflect.set(stored, witness, stamp)
  }

  function end(sessionId: string, requestId: string, finished: boolean) {
    const session = sessions.get(sessionId)
    if (!session || session.requestId !== requestId)
      return
    if (!finished || !session.sealed)
      return clear(sessionId)
    session.attempts.clear()
    session.active.value = true
  }

  return { begin, bind, clear, end, reserve, reset }
}
