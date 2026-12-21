import type { TextEvent } from '@xsai/text'

/**
 * Whether a text block starts with a call of one of the tools of the request. The result is undefined while the text is
 * too short to tell.
 *
 * Claude sometimes writes a tool call into its text instead of a tool use block. Such a call never runs, and the chat
 * keeps an empty reply from it. Text that only looks alike, for example another tag or an unknown tool, is an answer.
 * https://platform.claude.com/docs/en/build-with-claude/thinking-troubleshooting#tool-calls-or-xml-tags-appear-in-the-text-output
 *
 * @example
 * isWrittenCall('<invoke name="search">', ['search']) // => true
 * isWrittenCall('<invoker>', ['search']) // => false
 * isWrittenCall('<inv', ['search']) // => undefined
 */
function isWrittenCall(text: string, tools: readonly string[]): boolean | undefined {
  const start = text.trimStart().replace(/^<function_calls>\s*/, '')
  const name = /^<invoke\s+name="([^"]*)"/.exec(start)?.[1]
  if (name !== undefined)
    return tools.includes(name)
  const canBecomeCall = ['<function_calls>', '<invoke '].some(tag => tag.startsWith(start))
    || /^<invoke\s+[a-z]*(?:="?[^\s">]*)?$/.test(start)
  return canBecomeCall ? undefined : false
}

/**
 * Keeps tool calls that Claude writes into its text out of the chat.
 *
 * Each text block waits until its start tells whether it is a written call, and then streams. A block of plain text
 * passes at its first characters.
 *
 * A written call in a reply that showed nothing yet sends the request again, at most `retries` times. Such a retry
 * repeats nothing in the chat. A written call after shown content, or after the last retry, fails the reply. The chat
 * then offers a retry in place of an empty reply.
 *
 * @param send Sends the request.
 * @param tools The names of the tools that the request offers.
 */
export async function retryWrittenCalls(send: () => Promise<ReadableStream<TextEvent>>, tools: readonly string[], retries = 2): Promise<ReadableStream<TextEvent>> {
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
          verdict = isWrittenCall(judged.text, tools)
        }
        else if (value.type === 'content.end' && value.index === judged.index) {
          verdict = isWrittenCall(judged.text, tools) ?? false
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
