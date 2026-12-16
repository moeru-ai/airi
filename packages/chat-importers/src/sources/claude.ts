import type { ExportFiles, ImportedChat, ImportedExport, ImportedGroup, ImportedMessage } from '../types'

import * as v from 'valibot'

import { candidateJsonPaths, fileNameOf, readJson, timeOf } from '../json'

/**
 * The export of Claude (Settings, Privacy, Export data). Anthropic publishes no schema for it.
 * The fields come from the LibreChat importer (`api/server/utils/import/importers.js`) and from
 * https://portable-ai-memory.org/providers/anthropic/. Each field is optional here, so a change of the
 * export drops data and does not stop the import.
 */
const messageSchema = v.looseObject({
  sender: v.nullish(v.string()),
  text: v.nullish(v.string()),
  created_at: v.nullish(v.string()),
  content: v.nullish(v.array(v.looseObject({
    type: v.nullish(v.string()),
    text: v.nullish(v.string()),
    thinking: v.nullish(v.string()),
  }))),
})

const chatSchema = v.looseObject({
  uuid: v.nullish(v.string()),
  name: v.nullish(v.string()),
  created_at: v.nullish(v.string()),
  updated_at: v.nullish(v.string()),
  chat_messages: v.array(messageSchema),
})

const projectSchema = v.looseObject({
  uuid: v.string(),
  name: v.nullish(v.string()),
  prompt_template: v.nullish(v.string()),
  is_starter_project: v.nullish(v.boolean()),
})

const memoriesSchema = v.array(v.looseObject({
  conversations_memory: v.nullish(v.string()),
  project_memories: v.nullish(v.record(v.string(), v.nullish(v.string()))),
}))

type Message = v.InferOutput<typeof messageSchema>

function messageOf(message: Message, chatCreatedAt: number | undefined): ImportedMessage | undefined {
  if (message.sender !== 'human' && message.sender !== 'assistant')
    return undefined

  const blocks = message.content ?? []
  const blockText = blocks.filter(block => block.type === 'text').map(block => block.text?.trim()).filter(Boolean).join('\n\n')
  // An old export has only `text`. A new export repeats the text blocks there.
  const text = blockText || message.text?.trim() || ''
  const reasoning = blocks.filter(block => block.type === 'thinking').map(block => block.thinking?.trim()).filter(Boolean).join('\n\n')
  if (!text && !reasoning)
    return undefined

  const role = message.sender === 'human' ? 'user' : 'assistant'
  return {
    role,
    text,
    createdAt: timeOf(message.created_at) ?? chatCreatedAt,
    ...(role === 'assistant' && reasoning ? { reasoning } : {}),
  }
}

/**
 * The projects of the export. An old export has one `projects.json`. A new export has one file for each
 * project in a `projects` folder.
 */
async function readProjects(files: ExportFiles): Promise<ImportedGroup[]> {
  const groups: ImportedGroup[] = []
  for (const path of files.paths) {
    const inFolder = /(?:^|\/)projects\/[^/]+\.json$/.test(path)
    if (fileNameOf(path) !== 'projects.json' && !inFolder)
      continue
    const value = await readJson(files, path)
    for (const item of Array.isArray(value) ? value : [value]) {
      const project = v.safeParse(projectSchema, item)
      // Claude adds a starter project to each account. The user did not write it.
      if (!project.success || project.output.is_starter_project)
        continue
      groups.push({
        id: project.output.uuid,
        kind: 'project',
        name: project.output.name?.trim() || undefined,
        instructions: project.output.prompt_template?.trim() || undefined,
      })
    }
  }
  return groups
}

/** Reads a Claude export. Resolves to `undefined` when the files are not a Claude export. */
export async function readClaudeExport(files: ExportFiles): Promise<ImportedExport | undefined> {
  const chatsPath = candidateJsonPaths(files, /^conversations\.json$/)[0]
  if (!chatsPath)
    return undefined
  const items = v.safeParse(v.array(v.unknown()), await readJson(files, chatsPath))
  if (!items.success)
    return undefined

  const chats: ImportedChat[] = []
  let emptyChats = 0
  let matched = false
  for (const [index, item] of items.output.entries()) {
    const chat = v.safeParse(chatSchema, item)
    if (!chat.success)
      continue
    matched = true

    const createdAt = timeOf(chat.output.created_at)
    const messages = chat.output.chat_messages
      .map(message => messageOf(message, createdAt))
      .filter(message => message !== undefined)
    if (!messages.length) {
      emptyChats += 1
      continue
    }
    chats.push({
      id: chat.output.uuid ?? `${chatsPath}#${index}`,
      title: chat.output.name?.trim() || undefined,
      createdAt,
      updatedAt: timeOf(chat.output.updated_at),
      messages,
    })
  }
  if (!matched)
    return undefined

  const groups = await readProjects(files)
  const memoriesPath = files.paths.find(path => fileNameOf(path) === 'memories.json')
  const memories = memoriesPath ? v.safeParse(memoriesSchema, await readJson(files, memoriesPath)) : undefined
  const memory = memories?.success ? memories.output[0] : undefined
  for (const group of groups) {
    const groupMemory = memory?.project_memories?.[group.id]?.trim()
    if (groupMemory)
      group.memory = groupMemory
  }

  return {
    source: 'claude',
    chats,
    groups,
    memory: memory?.conversations_memory?.trim() || undefined,
    emptyChats,
  }
}
