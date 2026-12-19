import type { ExportFiles, ImportedChat, ImportedExport, ImportedGroup, ImportedMessage } from '../types'

import * as v from 'valibot'

import { candidateJsonPaths, readJson, timeOf } from '../json'

/**
 * The export of Grok (xAI account data export, `prod-grok-backend.json`). xAI publishes no schema for it.
 * The fields come from https://portable-ai-memory.org/ and observed `prod-grok-backend.json` archives.
 */
const grokTimeSchema = v.union([
  v.string(),
  v.number(),
  v.looseObject({
    $date: v.union([
      v.string(),
      v.number(),
      v.looseObject({ $numberLong: v.union([v.string(), v.number()]) }),
    ]),
  }),
])

const responseSchema = v.looseObject({
  _id: v.nullish(v.string()),
  id: v.nullish(v.string()),
  sender: v.nullish(v.string()),
  message: v.nullish(v.string()),
  thinking_trace: v.nullish(v.string()),
  create_time: v.nullish(grokTimeSchema),
  parent_response_id: v.nullish(v.string()),
  soft_deleted: v.nullish(v.boolean()),
})

const conversationEntrySchema = v.looseObject({
  conversation: v.looseObject({
    id: v.nullish(v.string()),
    title: v.nullish(v.string()),
    create_time: v.nullish(grokTimeSchema),
    modify_time: v.nullish(grokTimeSchema),
    updated_at: v.nullish(grokTimeSchema),
    project_id: v.nullish(v.string()),
    workspace_id: v.nullish(v.string()),
  }),
  responses: v.array(v.looseObject({
    response: responseSchema,
  })),
})

const projectSchema = v.looseObject({
  id: v.nullish(v.string()),
  project_id: v.nullish(v.string()),
  workspace_id: v.nullish(v.string()),
  name: v.nullish(v.string()),
  instructions: v.nullish(v.string()),
  custom_instructions: v.nullish(v.string()),
})

const exportSchema = v.looseObject({
  conversations: v.array(v.unknown()),
  projects: v.nullish(v.array(v.unknown())),
  workspaces: v.nullish(v.array(v.unknown())),
})

type GrokTime = v.InferOutput<typeof grokTimeSchema>
type GrokResponse = v.InferOutput<typeof responseSchema>

const exportFileName = /^prod-grok-backend\.json$/i

/** Unwraps MongoDB extended JSON timestamps (`{ $date: { $numberLong } }`) as well as ISO and Unix values. */
function grokTimeOf(value: GrokTime | null | undefined): number | undefined {
  if (value == null)
    return undefined
  if (typeof value === 'object' && '$date' in value) {
    const inner = value.$date
    if (typeof inner === 'object' && inner !== null && '$numberLong' in inner)
      return timeOf(inner.$numberLong)
    return timeOf(inner)
  }
  return timeOf(value)
}

interface IndexedResponse {
  response: GrokResponse
  id?: string
  createdAt?: number
  index: number
}

/**
 * Selects the newest branch when responses form a parent-child tree via `parent_response_id`.
 * Linear exports without parent links keep their chronological order.
 */
function activeResponses(raw: readonly { response: GrokResponse }[]): IndexedResponse[] {
  const items: IndexedResponse[] = raw
    .filter(({ response }) => !response.soft_deleted)
    .map(({ response }, index) => ({
      response,
      id: response._id ?? response.id ?? undefined,
      createdAt: grokTimeOf(response.create_time),
      index,
    }))

  const byId = new Map<string, IndexedResponse>()
  for (const item of items) {
    if (item.id)
      byId.set(item.id, item)
  }

  const parentIds = new Set<string>()
  let hasTree = false
  for (const item of items) {
    const parentId = item.response.parent_response_id
    if (parentId && byId.has(parentId)) {
      hasTree = true
      parentIds.add(parentId)
    }
  }

  if (!hasTree) {
    if (items.every(item => item.createdAt !== undefined))
      return [...items].sort((left, right) => (left.createdAt! - right.createdAt!) || (left.index - right.index))
    return items
  }

  const leaves = items.filter(item => !item.id || !parentIds.has(item.id))
  const candidates = leaves.length > 0 ? leaves : items
  const latest = candidates.reduce((best, current) => {
    const bestTime = best.createdAt ?? -1
    const currentTime = current.createdAt ?? -1
    if (currentTime !== bestTime)
      return currentTime > bestTime ? current : best
    return current.index > best.index ? current : best
  })

  const branch: IndexedResponse[] = []
  const visited = new Set<IndexedResponse>()
  for (let current: IndexedResponse | undefined = latest; current && !visited.has(current);) {
    visited.add(current)
    branch.push(current)
    const parentId: string | null | undefined = current.response.parent_response_id
    current = parentId ? byId.get(parentId) : undefined
  }
  return branch.reverse()
}

function roleOf(sender: string | null | undefined): 'user' | 'assistant' | undefined {
  const normalized = sender?.trim().toLowerCase()
  if (!normalized || normalized === 'system' || normalized === 'tool')
    return undefined
  return normalized === 'human' || normalized === 'user' ? 'user' : 'assistant'
}

function messagesOf(raw: readonly { response: GrokResponse }[], chatCreatedAt: number | undefined): ImportedMessage[] {
  const messages: ImportedMessage[] = []
  for (const item of activeResponses(raw)) {
    const role = roleOf(item.response.sender)
    if (!role)
      continue
    const text = item.response.message?.trim() ?? ''
    const reasoning = role === 'assistant' ? item.response.thinking_trace?.trim() || undefined : undefined
    if (!text && !reasoning)
      continue
    messages.push({
      role,
      text,
      createdAt: item.createdAt ?? chatCreatedAt,
      ...(reasoning ? { reasoning } : {}),
    })
  }
  return messages
}

function readGroups(rawProjects: readonly unknown[] | null | undefined, rawWorkspaces: readonly unknown[] | null | undefined): Map<string, ImportedGroup> {
  const groups = new Map<string, ImportedGroup>()
  for (const item of [...(rawProjects ?? []), ...(rawWorkspaces ?? [])]) {
    const parsed = v.safeParse(projectSchema, item)
    if (!parsed.success)
      continue
    const id = parsed.output.id ?? parsed.output.project_id ?? parsed.output.workspace_id
    if (!id || groups.has(id))
      continue
    groups.set(id, {
      id,
      kind: 'project',
      name: parsed.output.name?.trim() || undefined,
      instructions: (parsed.output.instructions ?? parsed.output.custom_instructions)?.trim() || undefined,
    })
  }
  return groups
}

/** Reads a Grok export. Resolves to `undefined` when the files are not a Grok export. */
export async function readGrokExport(files: ExportFiles): Promise<ImportedExport | undefined> {
  const paths = candidateJsonPaths(files, exportFileName)
  const chats: ImportedChat[] = []
  const groups = new Map<string, ImportedGroup>()
  let emptyChats = 0
  let matched = false

  for (const path of paths) {
    const parsed = v.safeParse(exportSchema, await readJson(files, path))
    if (!parsed.success)
      continue

    const fileGroups = readGroups(parsed.output.projects, parsed.output.workspaces)
    let fileMatched = false

    for (const [index, item] of parsed.output.conversations.entries()) {
      const entry = v.safeParse(conversationEntrySchema, item)
      if (!entry.success)
        continue
      fileMatched = true
      matched = true

      const { conversation, responses } = entry.output
      const createdAt = grokTimeOf(conversation.create_time)
      const messages = messagesOf(responses, createdAt)
      if (!messages.length) {
        emptyChats += 1
        continue
      }
      const rawGroupId = conversation.project_id ?? conversation.workspace_id ?? undefined
      const groupId = rawGroupId && fileGroups.has(rawGroupId) ? rawGroupId : undefined
      chats.push({
        id: conversation.id ?? `${path}#${index}`,
        title: conversation.title?.trim() || undefined,
        createdAt,
        updatedAt: grokTimeOf(conversation.modify_time ?? conversation.updated_at) ?? messages.at(-1)?.createdAt,
        messages,
        ...(groupId ? { groupId } : {}),
      })
    }

    if (fileMatched) {
      for (const [id, group] of fileGroups) {
        if (!groups.has(id))
          groups.set(id, group)
      }
    }
  }

  if (!matched)
    return undefined
  return { source: 'grok', chats, groups: [...groups.values()], emptyChats }
}
