import type { ChatAttachment } from '@proj-airi/core-agent'

import type { ChatHistoryItem, ChatPartCall } from '../../types/chat'

import { chatAssetIdFrom } from '../../libs/chat-assets'

/** Whether a call of a card script sent input to the desktop. */
export function actedOnDesktop(call: ChatPartCall) {
  return call.tool.endsWith('::computer_act')
}

/** Retry discards the entire suffix. Even an interrupted call without a result may already have sent input. */
export function retrySource(messages: readonly ChatHistoryItem[], index: number) {
  const target = messages[index]
  if (!target || (target.role !== 'user' && target.role !== 'assistant' && target.role !== 'error'))
    return

  let source = target.role === 'user' ? index : index - 1
  const preceding = messages[source]
  if (preceding?.role === 'assistant' && preceding.interrupted)
    source--
  if (messages[source]?.role !== 'user')
    return

  for (let i = source + 1; i < messages.length; i++) {
    const message = messages[i]
    if (message?.role !== 'assistant')
      continue
    if (message.slices.some(slice => slice.type === 'tool-call' && slice.toolCall.toolName === 'computer_act')
      || message.slices.some(slice => slice.type === 'part' && slice.calls?.some(actedOnDesktop))
      || message.generationTranscript?.rounds.some(round => round.toolInvocations.some(call => call.name === 'computer_act'))
      || message.tool_calls?.some(call => call.function.name === 'computer_act')
      || message.providerTranscript?.some(part => part.role === 'assistant' && part.tool_calls?.some(call => call.function.name === 'computer_act'))) {
      return 'desktop-action'
    }
  }
  return source
}

export function retryContentFrom(message: ChatHistoryItem | undefined): { text: string, attachments?: ChatAttachment[] } | null {
  if (!message || message.role !== 'user')
    return null

  if (typeof message.content === 'string') {
    const text = message.content.trim()
    return text ? { text } : null
  }

  if (!Array.isArray(message.content))
    return null

  const text = message.content.reduce<string[]>((texts, part) => {
    if (part.type !== 'text')
      return texts

    const value = part.text?.trim()
    if (value)
      texts.push(value)

    return texts
  }, []).join('\n\n')

  const attachments = message.content.flatMap((part): ChatAttachment[] => {
    if (part.type === 'input_audio') {
      const mimeType = part.input_audio.format === 'wav' ? 'audio/wav' : 'audio/mpeg'
      return [chatAssetIdFrom(part.input_audio.data)
        ? { type: 'audio', url: part.input_audio.data, mimeType }
        : { type: 'audio', data: part.input_audio.data, mimeType }]
    }
    if (part.type !== 'image_url')
      return []

    if (chatAssetIdFrom(part.image_url.url))
      return [{ type: 'image', url: part.image_url.url }]
    const match = /^data:([^;,]+);base64,(.+)$/.exec(part.image_url.url)
    return match ? [{ type: 'image' as const, mimeType: match[1], data: match[2] }] : []
  })

  return text || attachments.length ? { text, attachments } : null
}
