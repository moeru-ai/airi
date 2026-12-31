import type { TextEvent } from '@xsai/text'

// NOTICE:
// Claude can write a tool call into its text instead of a tool use block. The call never runs, and the chat keeps an
// empty reply from it.
// Anthropic documents this for Claude Opus 5 with thinking disabled. Claude Opus 5.5 also sent such replies to AIRI.
// Source: https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/prompting-claude-opus-5#running-with-thinking-disabled
// Remove this module when the supported Claude models no longer write calls into their text.

/**
 * Whether the start of a text block fits a call of one of the tools of the request.
 *
 * @example
 * startsLikeCall('<inv', ['search']) // => true
 * startsLikeCall('<invoke name="search">', ['search']) // => true
 * startsLikeCall('<invoker>', ['search']) // => false
 */
function startsLikeCall(text: string, tools: readonly string[]) {
  const start = text.trimStart().replace(/^<function_calls>\s*/, '')
  const name = /^<invoke\s+name="([^"]*)"/.exec(start)?.[1]
  if (name !== undefined)
    return tools.includes(name)
  return ['<function_calls>', '<invoke '].some(tag => tag.startsWith(start))
    || /^<invoke\s+[a-z]*(?:="?[^\s">]*)?$/.test(start)
}

/**
 * Whether a finished text block, which started like a call, is a call from its first tag to its last.
 *
 * Several calls can follow each other. A call without its end, or a block with other text beside the calls, can be an
 * answer about XML.
 *
 * @example
 * isWrittenCall('<invoke name="search"></invoke>') // => true
 * isWrittenCall('<invoke name="search"') // => false
 * isWrittenCall('<invoke name="search"></invoke> Then: <invoke name="search"></invoke>') // => false
 */
function isWrittenCall(text: string) {
  const beside = text.replaceAll(/<invoke\s+name="[^"]*"\s*>(?:\s*<parameter\s[^>]*>(?:(?!<\/parameter>)[\s\S])*<\/parameter>)*\s*<\/invoke>/g, '')
  return beside !== text && /^\s*(?:<function_calls>\s*<\/function_calls>\s*)?$/.test(beside)
}

/**
 * Keeps tool calls that Claude writes into its text out of the chat.
 *
 * A text block that starts like a call waits for its end, which tells whether it is one. A block of plain text passes at
 * its first characters.
 *
 * A written call in a reply that showed nothing yet sends the request again, at most `retries` times. Such a retry
 * repeats nothing in the chat. A written call after shown content, or after the last retry, fails the reply. The chat
 * then offers a retry in place of an empty reply.
 *
 * @param send Sends the request.
 * @param tools The names of the tools that the request offers.
 * @param retries Each retry costs the tokens of a whole request, so a model that repeats the call stops soon. @default 2
 */
export async function retryWrittenCalls(send: () => Promise<ReadableStream<TextEvent>>, tools: readonly string[], retries = 2): Promise<ReadableStream<TextEvent>> {
  let reader = (await send()).getReader()
  let cancelled = false
  let cancelReason: unknown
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
        if (cancelled)
          return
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
          verdict = startsLikeCall(judged.text, tools) ? undefined : false
        }
        else if (value.type === 'content.end' && value.index === judged.index) {
          verdict = isWrittenCall(judged.text)
        }
        if (verdict === false) {
          judged = undefined
          release()
          return
        }
        if (verdict === true) {
          await reader.cancel().catch(() => undefined)
          if (cancelled)
            return
          if (shown || retriesLeft <= 0)
            throw new Error('Claude wrote a tool call as text, so the reply has no answer.')
          retriesLeft--
          waiting = []
          judged = undefined
          reader = (await send()).getReader()
          if (cancelled) {
            await reader.cancel(cancelReason).catch(() => undefined)
            return
          }
        }
      }
    },
    async cancel(reason) {
      cancelled = true
      cancelReason = reason
      await reader.cancel(reason)
    },
  })
}
