import type { ExportFiles, ImportedChat, ImportedExport, ImportedMessage } from '../types'

import * as v from 'valibot'

import { candidateJsonPaths, readJson, timeOf } from '../json'

/**
 * The export of DeepSeek (Settings, Data, Export data). DeepSeek publishes no schema for it.
 * The fields come from observed `conversations.json` exports, where each node in `mapping` holds
 * `fragments` typed as `REQUEST`, `THINK`, or `RESPONSE`.
 */
const fragmentSchema = v.looseObject({
  type: v.nullish(v.string()),
  content: v.nullish(v.string()),
})

const nodeSchema = v.looseObject({
  id: v.nullish(v.string()),
  parent: v.nullish(v.string()),
  children: v.nullish(v.array(v.string())),
  message: v.nullish(v.looseObject({
    model: v.nullish(v.string()),
    inserted_at: v.nullish(v.string()),
    fragments: v.array(fragmentSchema),
  })),
})

const chatSchema = v.looseObject({
  id: v.nullish(v.string()),
  title: v.nullish(v.string()),
  inserted_at: v.nullish(v.string()),
  updated_at: v.nullish(v.string()),
  current_node: v.nullish(v.string()),
  mapping: v.record(v.string(), nodeSchema),
})

const wrappedSchema = v.looseObject({
  conversations: v.array(v.unknown()),
})

type Node = v.InferOutput<typeof nodeSchema>
type Chat = v.InferOutput<typeof chatSchema>

const chatFileName = /^conversations(?:-\d+)?\.json$/i

/**
 * DeepSeek chats share the `mapping` tree shape with ChatGPT. A DeepSeek chat has at least one node
 * with `fragments`, or an `inserted_at` timestamp on an empty root-only chat.
 */
function isDeepSeekChat(chat: Chat): boolean {
  const nodes = Object.values(chat.mapping)
  if (nodes.some(node => node.message != null))
    return true
  return typeof chat.inserted_at === 'string' && !('create_time' in chat) && !('conversation_id' in chat)
}

/**
 * Walks the active branch of a DeepSeek mapping tree. When `current_node` is absent, the walk starts
 * at `root` (or the first parentless node) and takes the last child at each step.
 */
function activeBranch(chat: Chat): Node[] {
  const { mapping } = chat
  const branch: Node[] = []
  const visited = new Set<string>()

  if (chat.current_node && mapping[chat.current_node]) {
    for (let id: string | null | undefined = chat.current_node; id && mapping[id] && !visited.has(id); id = mapping[id].parent) {
      visited.add(id)
      branch.push(mapping[id])
    }
    return branch.reverse()
  }

  let id: string | undefined = mapping.root
    ? 'root'
    : Object.keys(mapping).find(key => !mapping[key].parent || !mapping[mapping[key].parent])
  while (id && mapping[id] && !visited.has(id)) {
    visited.add(id)
    branch.push(mapping[id])
    id = mapping[id].children?.at(-1)
  }
  return branch
}

function messagesOf(chat: Chat): ImportedMessage[] {
  const messages: ImportedMessage[] = []
  const chatCreatedAt = timeOf(chat.inserted_at)

  for (const { message } of activeBranch(chat)) {
    if (!message)
      continue
    const createdAt = timeOf(message.inserted_at) ?? chatCreatedAt
    const requests: string[] = []
    const thoughts: string[] = []
    const responses: string[] = []

    for (const fragment of message.fragments) {
      const content = fragment.content?.trim()
      if (!content)
        continue
      const type = fragment.type?.trim().toUpperCase()
      if (type === 'REQUEST')
        requests.push(content)
      else if (type === 'THINK')
        thoughts.push(content)
      else if (type === 'RESPONSE')
        responses.push(content)
    }

    const requestText = requests.join('\n\n')
    if (requestText)
      messages.push({ role: 'user', text: requestText, createdAt })

    const responseText = responses.join('\n\n')
    const reasoning = thoughts.join('\n\n')
    if (responseText || reasoning) {
      messages.push({
        role: 'assistant',
        text: responseText,
        createdAt,
        ...(reasoning ? { reasoning } : {}),
      })
    }
  }
  return messages
}

function rawChatsOf(value: unknown): unknown[] | undefined {
  const array = v.safeParse(v.array(v.unknown()), value)
  if (array.success)
    return array.output
  const wrapped = v.safeParse(wrappedSchema, value)
  return wrapped.success ? wrapped.output.conversations : undefined
}

/** Reads a DeepSeek export. Resolves to `undefined` when the files are not a DeepSeek export. */
export async function readDeepSeekExport(files: ExportFiles): Promise<ImportedExport | undefined> {
  const paths = candidateJsonPaths(files, chatFileName)
  const chats: ImportedChat[] = []
  let emptyChats = 0
  let matched = false

  for (const path of paths) {
    const items = rawChatsOf(await readJson(files, path))
    if (!items)
      continue
    for (const [index, item] of items.entries()) {
      const chat = v.safeParse(chatSchema, item)
      if (!chat.success || !isDeepSeekChat(chat.output))
        continue
      matched = true

      const messages = messagesOf(chat.output)
      if (!messages.length) {
        emptyChats += 1
        continue
      }
      chats.push({
        id: chat.output.id ?? `${path}#${index}`,
        title: chat.output.title?.trim() || undefined,
        createdAt: timeOf(chat.output.inserted_at),
        updatedAt: timeOf(chat.output.updated_at),
        messages,
      })
    }
  }

  if (!matched)
    return undefined
  return { source: 'deepseek', chats, groups: [], emptyChats }
}
