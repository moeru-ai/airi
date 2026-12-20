import type { TextEvent } from '@xsai/text'

/**
 * The starts of a tool call that Claude writes into its text instead of a tool use block. Such a call never runs, and
 * the chat keeps an empty reply from it.
 * https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting#tool-calls-or-xml-tags-appear-in-the-text-output
 */
const WRITTEN_CALL_STARTS = ['<invoke', '<function_calls']

/** Whether the start of a text block is a written tool call, plain text, or still too short to tell (undefined). */
function isWrittenCall(text: string): boolean | undefined {
  const start = text.trimStart()
  if (start === '' || WRITTEN_CALL_STARTS.some(prefix => prefix.startsWith(start) && prefix !== start))
    return undefined
  return WRITTEN_CALL_STARTS.some(prefix => start.startsWith(prefix))
}

/**
 * Keeps tool calls that Claude writes into its text out of the chat.
 *
 * Each text block waits until its start tells whether it is a written call, which takes a few characters, and then
 * streams. A written call in a reply that showed nothing yet sends the request again, at most `retries` times, so a
 * retry repeats nothing in the chat. A written call after shown content, or after the last retry, fails the reply, so
 * the chat offers a retry in place of an empty reply.
 */
export async function retryWrittenCalls(send: () => Promise<ReadableStream<TextEvent>>, retries = 2): Promise<ReadableStream<TextEvent>> {
  let reader = (await send()).getReader()
  let retriesLeft = retries
  let shown = false
  let waiting: TextEvent[] = []
  let judged: { index: number, text: string } | undefined

  return new ReadableStream<TextEvent>({
    async pull(controller) {
      const release = () => {
        for (const event of waiting)
          controller.enqueue(event)
        waiting = []
        shown = true
      }
      for (;;) {
        const { done, value } = await reader.read()
        if (done) {
          release()
          controller.close()
          return
        }
        waiting.push(value)

        if (!judged) {
          if (value.type === 'content.start' && value.contentType === 'text') {
            judged = { index: value.index, text: '' }
            continue
          }
          // A step start or a raw event shows nothing yet.
          if (value.type === 'step.start' || value.type === 'raw')
            continue
          release()
          return
        }

        let verdict: boolean | undefined
        if (value.type === 'text.delta' && value.index === judged.index) {
          judged.text += value.delta
          verdict = isWrittenCall(judged.text)
        }
        else if (value.type === 'content.end' && value.index === judged.index) {
          verdict = isWrittenCall(judged.text) ?? false
        }
        if (verdict === false) {
          judged = undefined
          release()
          return
        }
        if (verdict === true) {
          await reader.cancel().catch(() => undefined)
          if (shown || retriesLeft <= 0)
            throw new Error('Claude wrote a tool call as text, so the reply has no answer.')
          retriesLeft--
          waiting = []
          judged = undefined
          reader = (await send()).getReader()
        }
      }
    },
    async cancel(reason) {
      await reader.cancel(reason)
    },
  })
}
