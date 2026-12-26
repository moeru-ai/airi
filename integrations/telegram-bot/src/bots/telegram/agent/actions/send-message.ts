import type { Message as LLMMessage } from '@xsai/text'
import type { Message } from 'grammy/types'

import type { BotContext, ChatContext } from '../../../../types'

import { env } from 'node:process'

import { useLogg } from '@guiiai/logg'
import { sleep } from '@moeru/std'
import { generateText } from '@xsai/text'
import { chat as createChatModel } from '@xsai/text-chat'
import { parse } from 'best-effort-json-parser'
import { randomInt } from 'es-toolkit'

import { recordMessage } from '../../../../models'
import { listJoinedChats } from '../../../../models/chats'
import { messageSplit } from '../../../../prompts'
import { cancellable } from '../../../../utils/promise'

export function parseMayStructuredMessage(responseText: string) {
  const logger = useLogg('parseMayStructuredMessage').useGlobalConfig()

  // eslint-disable-next-line regexp/no-super-linear-backtracking, regexp/optimal-quantifier-concatenation
  const result = /^\{(("?)*.*\s*)*\}$/mu.exec(responseText)
  if (result) {
    logger.withField('text', JSON.stringify(responseText)).withField('result', result).log('Multiple messages detected')

    const parsedResponse = parse(result[0]) as ({ messages?: unknown, reply_to_message_id?: unknown } | undefined)
    const hasMessagesArray = Array.isArray(parsedResponse?.messages)
    const messages = Array.isArray(parsedResponse?.messages)
      ? parsedResponse.messages.filter((message): message is string => typeof message === 'string' && message.trim() !== '')
      : []
    const replyToMessageId = typeof parsedResponse?.reply_to_message_id === 'string'
      ? parsedResponse.reply_to_message_id
      : undefined

    if (messages.length > 0) {
      return { messages, reply_to_message_id: replyToMessageId }
    }

    if (hasMessagesArray) {
      return null
    }

    return { messages: [responseText], reply_to_message_id: replyToMessageId }
  }

  return { messages: [responseText], reply_to_message_id: undefined }
}

export async function sendMessage(
  botContext: BotContext,
  chatContext: ChatContext,
  responseText: string,
  groupId: string,
  abortController: AbortController,
) {
  const logger = useLogg('imagineAnAction').useGlobalConfig()

  const chat = (await listJoinedChats()).find((chat) => {
    return chat.chat_id === groupId
  })
  botContext.logger.withField('chat', chat).log('Chat found')
  if (!chat) {
    botContext.logger.withField('groupId', groupId).log('Chat not found')
    return
  }

  const chatId = chat.chat_id

  // Cancel any existing task before starting a new one
  if (chatContext.currentTask) {
    chatContext.currentTask.cancel()
    chatContext.currentTask = null
  }

  // Note: removed "new messages arrived" check — it was preventing the bot
  // from ever responding in fast-paced chats. The agent loop handles new messages naturally.

  const systemContent = String(await messageSplit())
  const requestMessages: LLMMessage[] = [
    { role: 'system', content: systemContent },
    { role: 'user', content: 'This is the input message:' },
    { role: 'user', content: String(responseText) },
  ]

  const res = await generateText(createChatModel({
    apiKey: env.LLM_API_KEY!,
    baseURL: env.LLM_API_BASE_URL!,
    model: env.LLM_MODEL!,
    ...(env.LLM_OLLAMA_DISABLE_THINK ? { extraBody: { think: false } } : {}),
  }), {
    input: requestMessages,
    signal: abortController.signal,
  })
  const text = res.text
    .replace(/<think>[\s\S]*?<\/think>/, '')
    .replace(/^```json\s*\n/, '')
    .replace(/\n```$/, '')
    .replace(/^```\s*\n/, '')
    .replace(/\n```$/, '')
    .trim()
  if (!text) {
    throw new Error('No response text')
  }

  logger.withFields({
    messages: responseText,
    response: text,
    now: new Date().toLocaleString(),
    totalTokens: res.totalUsage?.totalTokens,
    promptTokens: res.totalUsage?.inputTokens,
    completion_tokens: res.totalUsage?.outputTokens,
  }).log('Message split')

  const structuredMessage = parseMayStructuredMessage(text)
  if (structuredMessage == null) {
    botContext.logger.log(`Not sending message to ${chatId} - no messages to send`)
    return
  }

  botContext.logger.withField('texts', structuredMessage).log('Sending messages')

  // If we get here, the task wasn't cancelled, so we can send the response
  for (let i = 0; i < structuredMessage.messages.length; i++) {
    const item = structuredMessage.messages[i]
    if (!item) {
      botContext.logger.log(`Not sending message to ${chatId} - no messages to send`)
      continue
    }

    // Create cancellable typing and reply tasks
    try {
      await botContext.bot.api.sendChatAction(chatId, 'typing')
    }
    catch {

    }
    await sleep(item.length * 50)

    const replyTask = cancellable((async (): Promise<Message.TextMessage> => {
      try {
        const validReplyToMessageId = structuredMessage.reply_to_message_id ? Number.parseInt(structuredMessage.reply_to_message_id) : undefined

        if (i === 0 && validReplyToMessageId && !Number.isNaN(validReplyToMessageId)) {
          const sentResult = await botContext.bot.api.sendMessage(chatId, item, { reply_parameters: { message_id: validReplyToMessageId } })
          return sentResult
        }
        else {
          const sentResult = await botContext.bot.api.sendMessage(chatId, item)
          return sentResult
        }
      }
      catch (err) {
        botContext.logger.withError(err).log('Failed to send message')
        throw err
      }
    })())

    chatContext.currentTask = replyTask
    const msg = await replyTask.promise
    await recordMessage(botContext.bot.botInfo, msg)
    await sleep(randomInt(50, 1000))
  }

  chatContext.currentTask = null
}
