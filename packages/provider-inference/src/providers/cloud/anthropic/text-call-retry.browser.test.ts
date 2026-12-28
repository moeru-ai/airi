import type { TextEvent } from '@xsai/text'

import { describe, expect, it } from 'vitest'

import { retryWrittenCalls } from './text-call-retry'

describe('retryWrittenCalls cancellation', () => {
  it('cancels a Claude retry that opens after the consumer stops the reply', async () => {
    const text = '<invoke name="search"></invoke>'
    const first = new ReadableStream<TextEvent>({
      start(controller) {
        controller.enqueue({ type: 'content.start', contentType: 'text', index: 0 })
        controller.enqueue({ type: 'text.delta', delta: text, index: 0 })
        controller.enqueue({ type: 'content.end', content: { type: 'text', text }, index: 0 })
        controller.close()
      },
    })
    const opening = Promise.withResolvers<void>()
    const retry = Promise.withResolvers<ReadableStream<TextEvent>>()
    const action = Promise.withResolvers<unknown>()
    let attempt = 0
    const stream = await retryWrittenCalls(async () => {
      if (++attempt === 1)
        return first
      opening.resolve()
      return retry.promise
    }, ['search'])

    await opening.promise
    await stream.cancel('stop')
    retry.resolve(new ReadableStream<TextEvent>({
      pull(controller) {
        action.resolve('read')
        controller.close()
      },
      cancel(reason) {
        action.resolve(reason)
      },
    }, { highWaterMark: 0 }))

    expect(await action.promise).toBe('stop')
  })

  it('does not start a Claude retry when the consumer stops while closing the first stream', async () => {
    const text = '<invoke name="search"></invoke>'
    const closing = Promise.withResolvers<void>()
    const releaseClose = Promise.withResolvers<void>()
    const events: TextEvent[] = [
      { type: 'content.start', contentType: 'text', index: 0 },
      { type: 'text.delta', delta: text, index: 0 },
      { type: 'content.end', content: { type: 'text', text }, index: 0 },
    ]
    let index = 0
    const first = new ReadableStream<TextEvent>({
      pull(controller) {
        if (index < events.length)
          controller.enqueue(events[index++])
      },
      cancel() {
        closing.resolve()
        return releaseClose.promise
      },
    })

    let attempts = 0
    const stream = await retryWrittenCalls(async () => {
      attempts++
      return first
    }, ['search'])

    await closing.promise
    const stopPromise = stream.cancel('stop')
    releaseClose.resolve()
    await stopPromise
    await new Promise(resolve => setTimeout(resolve, 0))

    expect(attempts).toBe(1)
  })
})
