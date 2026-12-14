import type { ImportedChat, ImportedExport, ImportedGroup, ProfileFact } from '@proj-airi/chat-importers'

import type { ChatHistoryItem } from '../types/chat'

/**
 * What the owner chose for one import from another AI app.
 * See `docs/ai/adr/2026-12-05-migrate-from-other-ai-apps.md`.
 */
export interface MigrationChoices {
  /** The export that the owner opened. Without it, the import has only the pasted reply. */
  export?: ImportedExport
  /** The character that takes the chats. `new` creates one with this name. */
  target: { kind: 'new', name: string } | { kind: 'existing', characterId: string }
  /** The groups of the export that become their own character. The chats of each other group go to the target. */
  characterGroupIds: readonly string[]
  /** How the other assistant talks, from the pasted reply. It becomes the description of a new target character. */
  persona: string
  /**
   * Facts about the owner, from the pasted reply. Each one becomes a general memory: the fact is the index line, and
   * its evidence is the body.
   */
  facts: ReadonlyArray<Pick<ProfileFact, 'text' | 'evidence' | 'date'>>
  /** Whether the memory text of the export becomes memory entries. */
  includeExportMemory: boolean
  /** Text in the language of the owner, for names and memory index lines that the export does not give. */
  labels: {
    /** The name of a group without a name. `index` counts such groups from 1. */
    unnamedGroup: (group: ImportedGroup, index: number) => string
    /** The index line of the memory text of the export. `part` is set when the text is split. */
    exportMemory: (part?: number) => string
  }
}

/**
 * The key of a character inside a plan. The target has the key `main`. A group has `group:<id>`.
 * The characters do not exist while the plan is made, so chats and memories name them by key.
 */
export type MigrationCharacterKey = 'main' | `group:${string}`

export interface PlannedCharacter {
  key: MigrationCharacterKey
  name: string
  /** How the character talks. */
  description?: string
  /** The instructions of the project that the character comes from. */
  systemPrompt?: string
}

export interface MigrationPlan {
  /** The characters to create. An existing target is not in this list. */
  characters: PlannedCharacter[]
  /** The existing character that takes the key `main`. Missing when `characters` creates the target, or when nothing needs it. */
  existingTargetId?: string
  chats: Array<{ character: MigrationCharacterKey, chat: ImportedChat }>
  /** Memory entries. An entry without a character is general. `date` is the day when the owner said the fact. */
  memories: Array<{ character?: MigrationCharacterKey, description: string, body: string, date?: string }>
}

/** The longest index line and the longest body that the memory tool writes. Imported entries keep the same limits. */
const memoryDescriptionLength = 150
const memoryBodyLength = 2000
/** Matches the server `character-memories` sync body cap so long imported facts split without losing text. */
const maxSyncedMemoryBodyLength = 64 * 1024

function splitByMaxLength(text: string, maxLength: number): string[] {
  if (text.length <= maxLength)
    return [text]
  const parts: string[] = []
  for (let start = 0; start < text.length; start += maxLength) {
    const part = text.slice(start, start + maxLength).trim()
    if (part)
      parts.push(part)
  }
  return parts
}

/**
 * Splits a long memory text into bodies that fit one entry. It cuts between paragraphs, then between lines.
 * A line that is longer than one entry is cut by length.
 */
function memoryBodiesOf(text: string): string[] {
  const bodies: string[] = []
  let current = ''
  const pieces = text.split(/\n{2,}/).flatMap(paragraph => paragraph.length > memoryBodyLength ? paragraph.split('\n') : [paragraph])
  for (const piece of pieces) {
    for (let start = 0; start < piece.length; start += memoryBodyLength) {
      const part = piece.slice(start, start + memoryBodyLength).trim()
      if (!part)
        continue
      if (current && current.length + part.length + 2 > memoryBodyLength) {
        bodies.push(current)
        current = ''
      }
      current = current ? `${current}\n\n${part}` : part
    }
  }
  if (current)
    bodies.push(current)
  return bodies
}

function memoriesOfText(text: string | undefined, label: (part?: number) => string, character?: MigrationCharacterKey): MigrationPlan['memories'] {
  const bodies = memoryBodiesOf(text ?? '')
  return bodies.map((body, index) => ({
    ...(character ? { character } : {}),
    description: label(bodies.length > 1 ? index + 1 : undefined),
    body,
  }))
}

/**
 * Turns the choices of the owner into the characters, chats, and memory entries of one import.
 * It reads no store and writes nothing.
 *
 * A new target is created only when it gets chats or a persona. An import of facts alone creates no character.
 */
export function planMigration(choices: MigrationChoices): MigrationPlan {
  const groups = choices.export?.groups ?? []
  const characterGroups = groups.filter(group => choices.characterGroupIds.includes(group.id))
  const characterGroupIds = new Set(characterGroups.map(group => group.id))

  const chats = (choices.export?.chats ?? []).map(chat => ({
    character: (chat.groupId && characterGroupIds.has(chat.groupId) ? `group:${chat.groupId}` : 'main') as MigrationCharacterKey,
    chat,
  }))

  let unnamed = 0
  const characters: PlannedCharacter[] = characterGroups.map(group => ({
    key: `group:${group.id}`,
    name: group.name || choices.labels.unnamedGroup(group, ++unnamed),
    ...(group.instructions ? { systemPrompt: group.instructions } : {}),
  }))

  const persona = choices.persona.trim()
  const targetHasChats = chats.some(item => item.character === 'main')
  const plan: MigrationPlan = { characters, chats, memories: [] }
  if (choices.target.kind === 'existing') {
    if (targetHasChats)
      plan.existingTargetId = choices.target.characterId
  }
  else if (targetHasChats || persona) {
    characters.unshift({ key: 'main', name: choices.target.name.trim(), ...(persona ? { description: persona } : {}) })
  }

  for (const fact of choices.facts) {
    const text = fact.text.trim()
    if (!text)
      continue
    // A run always sees the index line, and it reads the body for details. So the body holds only what the index line
    // does not say. An entry needs a body, so a fact without evidence repeats there.
    // A long fact does not fit in the index line. Its body then holds the whole fact before the evidence.
    const evidence = fact.evidence?.trim()
    const fits = text.length <= memoryDescriptionLength
    // Keep all text of an imported fact, splitting only above the server sync cap so every entry can synchronize.
    const body = fits && evidence ? evidence : [text, evidence].filter(Boolean).join('\n')
    const description = text.slice(0, memoryDescriptionLength)
    for (const part of splitByMaxLength(body, maxSyncedMemoryBodyLength))
      plan.memories.push({ description, body: part, ...(fact.date ? { date: fact.date } : {}) })
  }

  if (choices.includeExportMemory) {
    plan.memories.push(...memoriesOfText(choices.export?.memory, choices.labels.exportMemory))
    for (const group of characterGroups)
      plan.memories.push(...memoriesOfText(group.memory, choices.labels.exportMemory, `group:${group.id}`))
  }
  return plan
}

/** Whether a plan adds nothing, so the import has nothing to do. */
export function isEmptyPlan(plan: MigrationPlan) {
  return plan.characters.length === 0 && plan.chats.length === 0 && plan.memories.length === 0
}

/**
 * Converts the messages of an imported chat to stored chat history. The thinking text of a reply becomes its reasoning.
 * A reply with thinking only keeps an empty text, so the reasoning still shows.
 */
export function historyItemsOf(chat: ImportedChat): ChatHistoryItem[] {
  return chat.messages.map((message): ChatHistoryItem => {
    const createdAt = message.createdAt === undefined ? {} : { createdAt: message.createdAt }
    if (message.role === 'user')
      return { role: 'user', content: message.text, ...createdAt }
    return {
      role: 'assistant',
      content: message.text,
      slices: message.text ? [{ type: 'text', text: message.text }] : [],
      tool_results: [],
      ...(message.reasoning ? { categorization: { speech: message.text, reasoning: message.reasoning } } : {}),
      ...createdAt,
    }
  })
}
