import type { ExportFiles, ImportedChat, ImportedExport, ImportedGroup, ImportedMessage } from '../types'

import * as v from 'valibot'

import { candidateJsonPaths, readJson, timeOf } from '../json'

/**
 * The export of ChatGPT (Settings, Data controls, Export data). OpenAI publishes no schema for it.
 * The fields come from the LibreChat importer (`api/server/utils/import/importers.js`) and from
 * https://portable-ai-memory.org/providers/openai/. Each field is optional here, so a change of the
 * export drops data and does not stop the import.
 */
const nodeSchema = v.looseObject({
  parent: v.nullish(v.string()),
  children: v.nullish(v.array(v.string())),
  message: v.nullish(v.looseObject({
    author: v.nullish(v.looseObject({ role: v.nullish(v.string()) })),
    create_time: v.nullish(v.number()),
    recipient: v.nullish(v.string()),
    content: v.nullish(v.looseObject({
      content_type: v.nullish(v.string()),
      parts: v.nullish(v.array(v.unknown())),
      thoughts: v.nullish(v.array(v.looseObject({ content: v.nullish(v.string()) }))),
    })),
    metadata: v.nullish(v.looseObject({
      is_visually_hidden_from_conversation: v.nullish(v.boolean()),
      is_user_system_message: v.nullish(v.boolean()),
    })),
  })),
})

const chatSchema = v.looseObject({
  id: v.nullish(v.string()),
  conversation_id: v.nullish(v.string()),
  title: v.nullish(v.string()),
  create_time: v.nullish(v.number()),
  update_time: v.nullish(v.number()),
  current_node: v.nullish(v.string()),
  gizmo_id: v.nullish(v.string()),
  gizmo_type: v.nullish(v.string()),
  mapping: v.record(v.string(), nodeSchema),
})

type Node = v.InferOutput<typeof nodeSchema>
type Chat = v.InferOutput<typeof chatSchema>

/** A large export splits its chats into `conversations-000.json`, `conversations-001.json`, and so on. */
const chatFileName = /^conversations(?:-\d+)?\.json$/

/** The content types that hold what the user or the assistant said. The other types are tool input and tool output. */
const spokenContentTypes = new Set(['text', 'multimodal_text'])

/**
 * The nodes from the first message to the current one. A chat is a tree: an edit or a new reply adds a branch.
 * `current_node` names the end of the branch that the user saw last. Without it, the walk takes the last child
 * at each node, which is the newest branch.
 */
function currentBranch(chat: Chat): Node[] {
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

  let id = Object.keys(mapping).find(key => !mapping[key].parent || !mapping[mapping[key].parent])
  while (id && mapping[id] && !visited.has(id)) {
    visited.add(id)
    branch.push(mapping[id])
    id = mapping[id].children?.at(-1)
  }
  return branch
}

function textOf(parts: readonly unknown[] | null | undefined) {
  // An image or a file is an object part. Only the string parts are text.
  return (parts ?? []).filter((part): part is string => typeof part === 'string').join('\n').trim()
}

function messagesOf(chat: Chat): ImportedMessage[] {
  const messages: ImportedMessage[] = []
  let reasoning = ''

  for (const { message } of currentBranch(chat)) {
    const role = message?.author?.role
    const content = message?.content
    if (!message || !content || (role !== 'user' && role !== 'assistant'))
      continue
    // The custom instructions of the user are a hidden user message.
    if (message.metadata?.is_visually_hidden_from_conversation || message.metadata?.is_user_system_message)
      continue

    if (role === 'assistant' && content.content_type === 'thoughts') {
      const thoughts = (content.thoughts ?? []).map(thought => thought.content?.trim()).filter(Boolean).join('\n\n')
      reasoning = [reasoning, thoughts].filter(Boolean).join('\n\n')
      continue
    }
    // An assistant message to a tool, for example `python`, is a tool call.
    if (role === 'assistant' && message.recipient && message.recipient !== 'all')
      continue
    if (!spokenContentTypes.has(content.content_type ?? ''))
      continue

    const text = textOf(content.parts)
    if (!text)
      continue

    const last = messages.at(-1)
    // One reply can be several nodes, with tool calls between them. They show as one reply.
    if (last && last.role === role && role === 'assistant') {
      last.text = `${last.text}\n\n${text}`
      // Thoughts between two parts of one reply belong to that reply, not to the next one.
      if (reasoning)
        last.reasoning = [last.reasoning, reasoning].filter(Boolean).join('\n\n')
      reasoning = ''
      continue
    }
    messages.push({
      role,
      text,
      createdAt: timeOf(message.create_time) ?? timeOf(chat.create_time),
      ...(role === 'assistant' && reasoning ? { reasoning } : {}),
    })
    if (role === 'assistant')
      reasoning = ''
  }
  return messages
}

/** DeepSeek exports also use `mapping`, with `fragments` on messages instead of `author` and `content`. */
function looksLikeDeepSeekChat(chat: Chat): boolean {
  return Object.values(chat.mapping).some((node) => {
    const message = node.message as Record<string, unknown> | null | undefined
    return Boolean(message && Array.isArray(message.fragments) && !message.author && !message.content)
  })
}

/** Reads a ChatGPT export. Resolves to `undefined` when the files are not a ChatGPT export. */
export async function readChatGptExport(files: ExportFiles): Promise<ImportedExport | undefined> {
  const paths = candidateJsonPaths(files, chatFileName)
  const chats: ImportedChat[] = []
  const groups = new Map<string, ImportedGroup>()
  let emptyChats = 0
  let matched = false

  for (const path of paths) {
    const parsed = v.safeParse(v.array(v.unknown()), await readJson(files, path))
    if (!parsed.success)
      continue
    for (const [index, item] of parsed.output.entries()) {
      const chat = v.safeParse(chatSchema, item)
      if (!chat.success || looksLikeDeepSeekChat(chat.output))
        continue
      matched = true

      const messages = messagesOf(chat.output)
      if (!messages.length) {
        emptyChats += 1
        continue
      }
      const { gizmo_id: groupId, gizmo_type: groupType } = chat.output
      if (groupId && !groups.has(groupId)) {
        // ChatGPT stores a project as a gizmo of the type `snorlax`, with an id that starts with `g-p-`.
        const isProject = groupType === 'snorlax' || groupId.startsWith('g-p-')
        groups.set(groupId, { id: groupId, kind: isProject ? 'project' : 'gpt' })
      }
      chats.push({
        id: chat.output.conversation_id ?? chat.output.id ?? `${path}#${index}`,
        title: chat.output.title?.trim() || undefined,
        createdAt: timeOf(chat.output.create_time),
        updatedAt: timeOf(chat.output.update_time),
        messages,
        ...(groupId ? { groupId } : {}),
      })
    }
  }

  if (!matched)
    return undefined
  return { source: 'chatgpt', chats, groups: [...groups.values()], emptyChats }
}
