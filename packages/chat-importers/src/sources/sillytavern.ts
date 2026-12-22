import type { ExportFiles, ImportedChat, ImportedExport, ImportedMessage } from '../types'

import { isValid, parse } from 'date-fns'

import * as v from 'valibot'

import { fileNameOf, timeOf } from '../json'

/**
 * The chat history format of SillyTavern (`.jsonl`, also used by Character.AI export tools).
 * Line 1 holds optional chat metadata (`user_name`, `character_name`, `create_date`, `chat_metadata`).
 * Each following line holds one message with `is_user`, `mes`, optional `send_date`, and `extra.reasoning`.
 */
const headerSchema = v.looseObject({
  user_name: v.nullish(v.string()),
  character_name: v.nullish(v.string()),
  create_date: v.nullish(v.union([v.string(), v.number()])),
  chat_metadata: v.nullish(v.looseObject({
    title: v.nullish(v.string()),
  })),
})

const messageSchema = v.looseObject({
  name: v.nullish(v.string()),
  is_user: v.boolean(),
  is_system: v.nullish(v.boolean()),
  mes: v.string(),
  send_date: v.nullish(v.union([v.string(), v.number()])),
  extra: v.nullish(v.looseObject({
    reasoning: v.nullish(v.string()),
  })),
})

type Header = v.InferOutput<typeof headerSchema>
type Message = v.InferOutput<typeof messageSchema>

const sillyTavernDateFormats = [
  'yyyy-MM-dd@HH\'h\'mm\'m\'ss\'s\'',
  'yyyy-MM-dd @HH\'h\' mm\'m\' ss\'s\' SSS\'ms\'',
  'MMMM d, yyyy h:mma',
  'MMMM d, yyyy h:mm a',
  'M/d/yyyy, h:mm:ss a',
  'M/d/yyyy, h:mm a',
  'yyyy-MM-dd HH:mm:ss',
]

function sillyTavernTimeOf(value: string | number | null | undefined): number | undefined {
  const direct = timeOf(value)
  if (direct !== undefined)
    return direct
  if (typeof value !== 'string')
    return undefined
  const trimmed = value.trim()
  if (!trimmed)
    return undefined
  const reference = new Date(0)
  for (const format of sillyTavernDateFormats) {
    const parsed = parse(trimmed, format, reference)
    if (isValid(parsed))
      return parsed.getTime()
  }
  return undefined
}

function fileStemOf(path: string): string {
  const name = fileNameOf(path)
  return name.replace(/\.jsonl$/i, '').trim()
}

function isSillyTavernHeader(value: unknown): Header | undefined {
  const parsed = v.safeParse(headerSchema, value)
  if (!parsed.success)
    return undefined
  const header = parsed.output
  if (header.user_name || header.character_name || header.chat_metadata || header.create_date != null)
    return header
  return undefined
}

function parseJsonLines(text: string): unknown[] | undefined {
  const lines = text.split(/\r?\n/).map(line => line.trim()).filter(Boolean)
  if (!lines.length)
    return undefined
  const items: unknown[] = []
  for (const line of lines) {
    try {
      items.push(JSON.parse(line) as unknown)
    }
    catch {
      return undefined
    }
  }
  return items
}

function isJsonlPath(path: string): boolean {
  const name = fileNameOf(path)
  if (path.startsWith('__MACOSX/') || name.startsWith('._'))
    return false
  return name.toLowerCase().endsWith('.jsonl')
}

/** Reads a SillyTavern `.jsonl` export or a `.zip` containing `.jsonl` chats. */
export async function readSillyTavernExport(files: ExportFiles): Promise<ImportedExport | undefined> {
  const paths = files.paths.filter(isJsonlPath).sort()
  const chats: ImportedChat[] = []
  let emptyChats = 0
  let matched = false

  for (const path of paths) {
    const items = parseJsonLines(await files.readText(path))
    if (!items)
      continue

    let header: Header | undefined
    let startIndex = 0
    if (!v.safeParse(messageSchema, items[0]).success) {
      header = isSillyTavernHeader(items[0])
      if (!header)
        continue
      startIndex = 1
    }

    const rawMessages: Message[] = []
    for (let index = startIndex; index < items.length; index += 1) {
      const parsed = v.safeParse(messageSchema, items[index])
      if (parsed.success)
        rawMessages.push(parsed.output)
    }

    const hasHeaderIdentity = Boolean(header?.character_name || header?.chat_metadata)
    if (!rawMessages.length && (startIndex !== 1 || items.length !== 1 || !hasHeaderIdentity))
      continue
    matched = true

    const headerCreatedAt = sillyTavernTimeOf(header?.create_date)
    const messages: ImportedMessage[] = []
    for (const item of rawMessages) {
      if (item.is_system)
        continue
      const role = item.is_user ? 'user' : 'assistant'
      const text = item.mes.trim()
      const reasoning = role === 'assistant' ? item.extra?.reasoning?.trim() || undefined : undefined
      if (!text && !reasoning)
        continue
      messages.push({
        role,
        text,
        createdAt: sillyTavernTimeOf(item.send_date),
        ...(reasoning ? { reasoning } : {}),
      })
    }

    if (!messages.length) {
      emptyChats += 1
      continue
    }

    const createdAt = headerCreatedAt ?? messages[0]?.createdAt
    const updatedAt = messages.at(-1)?.createdAt ?? createdAt
    const title = header?.chat_metadata?.title?.trim() || header?.character_name?.trim() || fileStemOf(path) || undefined
    chats.push({
      id: path,
      title,
      createdAt,
      updatedAt,
      messages,
    })
  }

  if (!matched)
    return undefined
  return { source: 'sillytavern', chats, groups: [], emptyChats }
}
