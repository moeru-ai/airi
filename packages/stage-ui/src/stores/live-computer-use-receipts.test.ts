import { describe, expect, it, vi } from 'vitest'
import { computed, nextTick, reactive, shallowRef, watch } from 'vue'

import { deserializeFollowerSnapshot } from '../libs/pinia/replicated-chat-history'
import { attribution, capturedReply, context, delivered } from './fixtures/computer-use'
import { createLiveComputerUseReceipts } from './live-computer-use-receipts'

function replicatedHistory(reply: ReturnType<typeof capturedReply>) {
  const snapshot = deserializeFollowerSnapshot({ sessionMessages: { [context.sessionId]: [reply] } })
  return snapshot.sessionMessages[context.sessionId] as typeof reply[]
}

describe('live Computer Use input delivery', () => {
  function start(revoke?: (requestId: string) => void) {
    const receipts = createLiveComputerUseReceipts(revoke)
    const message = capturedReply()
    const stored = { ...message }
    receipts.begin(context, 'request')
    const accept = receipts.reserve('request', attribution)
    return { receipts, message, stored, accept }
  }

  it('requires the original local reply plus a completed, current generation', () => {
    const { receipts, message, stored, accept } = start()
    const original = JSON.stringify(stored)
    accept!('e1', true)
    receipts.bind('request', context, message, () => [stored])
    expect(delivered(stored)).toBe(false)
    const delivery = receipts.end('session', 'request', true)!
    expect(delivered(stored)).toBe(false)
    receipts.confirm(delivery)
    expect(delivered(stored)).toBe(true)
    expect(JSON.stringify(stored)).toBe(original)
    expect(delivered(structuredClone(stored))).toBe(false)
    expect(delivered({ ...stored })).toBe(false)
    receipts.begin({ ...context, turnId: 'other' }, 'later')
    expect(delivered(stored)).toBe(false)
  })

  it('discards a late Host confirmation after the next request has started', () => {
    const { receipts, message, stored, accept } = start()
    accept!('e1', true)
    receipts.bind('request', context, message, () => [stored])
    const delivery = receipts.end('session', 'request', true)!
    receipts.begin({ ...context, turnId: 'other' }, 'later')
    receipts.confirm(delivery)
    expect(delivered(stored)).toBe(false)
  })

  // https://github.com/moeru-ai/airi/pull/3803#discussion_r4903329047
  // ROOT CAUSE:
  // Pinia copies the history without private evidence. Only an independent live receipt can bind that copy.
  it.each(['receipt first', 'snapshot first'])('binds a follower receipt with the %s', async (order) => {
    const { receipts, message, stored, accept } = start()
    accept!('e1', true)
    receipts.bind('request', context, message, () => [stored])
    const delivery = receipts.end('session', 'request', true)
    expect(delivery).toBeDefined()
    const follower = createLiveComputerUseReceipts()
    const replica = replicatedHistory(stored)
    const copy = reactive(replica[0]!)
    const history = shallowRef(order === 'receipt first' ? [] : replica)
    const visible = computed(() => delivered(copy))
    let proposals = 0
    const stop = watch(copy, () => proposals++, { flush: 'sync' })
    expect(visible.value).toBe(false)
    follower.follow(structuredClone(delivery!), () => history.value)
    history.value = replica
    await nextTick()
    expect(visible.value).toBe(true)
    const restored = structuredClone(stored)
    history.value = [restored]
    await nextTick()
    expect(delivered(restored)).toBe(false)
    history.value = replicatedHistory(stored)
    await nextTick()
    expect(delivered(history.value[0]!)).toBe(false)
    follower.reset()
    expect(visible.value).toBe(false)
    expect(proposals).toBe(0)
    stop()
  })

  it('drops a pending receipt on revocation and refuses a different invocation', async () => {
    const { receipts, message, stored, accept } = start()
    accept!('e1', true)
    receipts.bind('request', context, message, () => [stored])
    const delivery = receipts.end('session', 'request', true)!
    const follower = createLiveComputerUseReceipts()
    const replica = replicatedHistory(stored)
    const copy = replica[0]!
    const history = shallowRef<typeof stored[]>([])
    follower.follow(delivery, () => history.value)
    follower.forget('request')
    history.value = replica
    await nextTick()
    expect(delivered(copy)).toBe(false)
    follower.follow({ ...delivery, calls: [{ ...delivery.calls[0]!, invocationId: 'different' }] }, () => history.value)
    expect(delivered(copy)).toBe(false)
  })

  it('revokes the Stage receipt if the original reply is replaced during confirmation', () => {
    const revoke = vi.fn()
    const { receipts, message, stored, accept } = start(revoke)
    const history = shallowRef([stored])
    accept!('e1', true)
    receipts.bind('request', context, message, () => history.value)
    const delivery = receipts.end('session', 'request', true)!
    history.value = [structuredClone(stored)]
    receipts.confirm(delivery)

    expect(revoke).toHaveBeenCalledExactlyOnceWith('request')
    expect(delivered(stored)).toBe(false)
    expect(delivered(history.value[0]!)).toBe(false)
  })

  it('expires the follower receipt after a reply rewrite, even if a later snapshot restores the original contents', () => {
    const { receipts, message, stored, accept } = start()
    accept!('e1', true)
    receipts.bind('request', context, message, () => [stored])
    const delivery = receipts.end('session', 'request', true)!
    const replica = replicatedHistory(stored)
    const history = shallowRef(replica)
    const follower = createLiveComputerUseReceipts()
    follower.follow(delivery, () => history.value)
    expect(delivered(replica[0]!)).toBe(true)

    const rewrite = replicatedHistory({ ...stored, content: 'A changed reply' })
    history.value = rewrite
    expect(delivered(rewrite[0]!)).toBe(false)
    expect(delivered(replica[0]!)).toBe(false)
    history.value = replicatedHistory(stored)
    expect(delivered(history.value[0]!)).toBe(false)
    receipts.reset()
    follower.reset()
  })

  it.each(['call', 'result', 'invocation', 'projection', 'missing', 'interrupted', 'elsewhere', 'inline', 'replaced', 'failed', 'duplicate'] as const)('rejects a %s conflict', (kind) => {
    const { receipts, message, stored, accept } = start()
    const turn = message.generationTranscript!
    const round = turn.rounds[0]!
    switch (kind) {
      case 'call': stored.slices.push(stored.slices[0]!)
        break
      case 'result': stored.tool_results.push(stored.tool_results[0]!)
        break
      case 'invocation': turn.rounds.push({ ...round, id: 'turn/1' })
        break
      case 'projection': round.projectionIssues.push('ambiguous')
        break
      case 'missing': stored.tool_results.length = 0
        break
      case 'interrupted': stored.interrupted = true
        break
      case 'elsewhere': turn.id = 'wrong'
        break
      case 'inline': stored.slices.push({ type: 'tool-call-result', id: 'call', result: 'ok' })
        break
      case 'replaced': stored.tool_results = structuredClone(message.tool_results)
        break
      case 'failed': round.toolInvocations[0]!.execution = { status: 'cancelled' }
        break
      case 'duplicate': receipts.reserve('request', attribution)
        break
    }
    accept!('e1', true)
    receipts.bind('request', context, message, () => [stored])
    const delivery = receipts.end('session', 'request', true)
    if (delivery)
      receipts.confirm(delivery)
    expect(delivered(stored)).toBe(false)
  })

  it.each(['cancelled', 'wrong request', 'wrong source', 'wrong session', 'wrong execution id', 'wrong projection kind', 'wrong turn', 'late promise', 'superseded', 'replacement after bind', 'reset'] as const)('rejects %s', (kind) => {
    const { receipts, message, stored, accept } = start()
    const source = { ...context }
    if (kind === 'wrong source')
      source.message = { ...context.message, id: 'another-generation' }
    if (kind === 'wrong session')
      source.sessionId = 'other'
    if (kind === 'wrong turn')
      source.turnId = 'other'
    if (kind === 'superseded')
      receipts.begin(context, 'later')
    if (kind !== 'late promise')
      accept!(kind === 'wrong execution id' ? 'other' : 'e1', kind !== 'wrong projection kind')
    receipts.bind(kind === 'wrong request' ? 'wrong' : 'request', source, message, () => [stored])
    if (kind === 'late promise')
      accept!('e1', true)
    const delivery = receipts.end('session', 'request', kind !== 'cancelled')
    if (delivery)
      receipts.confirm(delivery)
    if (kind === 'replacement after bind')
      stored.tool_results = structuredClone(stored.tool_results)
    if (kind === 'reset')
      receipts.reset()
    expect(delivered(stored)).toBe(false)
  })
})
