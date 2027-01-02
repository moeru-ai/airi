import type { ExecutableTool, JSONSchema7 } from '@xsai/text'
import type { InferIssue } from 'valibot'

import type { MemoryEntry, MemoryWrite } from '../types/memory'
import type { ApprovalRequest, ApprovalText } from './approval'

import { tool } from '@xsai/text'
import { array, description, maxLength, minLength, nullable, picklist, pipe, regex, safeParse, strictObject, string } from 'valibot'
import { toJsonSchema } from 'xsschema'

import { approvalProblems, approvalSettled, keptUnits, requestApproval } from './approval'
import { PROPOSE_RECIPE_TOOL_NAME } from './propose-recipe'

export const READ_MEMORY_TOOL_NAME = 'builtIn_readMemory'
export const WRITE_MEMORY_TOOL_NAME = 'builtIn_writeMemory'
export const FORGET_MEMORY_TOOL_NAME = 'builtIn_forgetMemory'
export const SHARE_MEMORY_TOOL_NAME = 'builtIn_shareMemory'
export const CHANGE_GENERAL_MEMORY_TOOL_NAME = 'builtIn_changeGeneralMemory'

const idSchema = pipe(string(), minLength(1), description('The entry id, as the memory index shows it.'))
const readParameters = strictObject({
  ids: pipe(array(idSchema), minLength(1), description('Every entry that the reply needs, so one call reads them all.')),
})
/** Forgetting an entry takes only its id. */
const forgetParameters = strictObject({ id: idSchema })
/** The longest index line of an entry. */
const DESCRIPTION_LIMIT = 150
/** The longest fact of an entry. */
const BODY_LIMIT = 2000

// Strict function calling needs every property in `required`, in nested objects too, so a new entry gives a null id.
const entrySchema = strictObject({
  id: pipe(nullable(string()), description('The id of the entry to change, as the memory index shows it. Null for a new entry.')),
  description: pipe(string(), minLength(1), maxLength(DESCRIPTION_LIMIT), regex(/\S/), description('One line for the index. When the fact fits in one line, write the fact itself. Otherwise write when the fact matters.')),
  body: pipe(string(), minLength(1), maxLength(BODY_LIMIT), regex(/\S/), description('The fact itself, with what makes it true or when it was said.')),
})
const writeParameters = strictObject({
  entries: pipe(array(entrySchema), minLength(1), description('Every fact to save in this turn, one entry per fact.')),
})

function writeProblem(issue: InferIssue<typeof writeParameters>) {
  if (issue.path && issue.path[0].key !== 'entries')
    return 'Remove unexpected top-level fields.'

  const index = issue.path?.[1]?.key
  if (typeof index !== 'number')
    return 'Give an entries array with at least one memory.'

  const entry = `Entry ${index + 1}`
  const field = issue.path?.[2]?.key
  if (field === 'id')
    return `${entry} needs an id to update a memory or null to add one.`
  if (field === 'description' || field === 'body') {
    if (issue.type === 'max_length')
      return `${entry} exceeds the ${field} limit of ${issue.requirement} characters.`
    return `${entry} needs a nonblank ${field}.`
  }
  return `${entry} must contain only id, description, and body.`
}

/** Sharing takes the ids of the character's own entries, all of them in one call, so the owner decides once. */
const shareParameters = strictObject({
  ids: pipe(array(idSchema), minLength(1), description('Every one of your own entries to share in this turn, in one call.')),
})

/** One change of general entries that the owner can allow. Strict function calling needs nulls for unused fields. */
const generalChangeSchema = strictObject({
  action: pipe(picklist(['rewrite', 'merge', 'forget']), description('rewrite: one entry gets new text. merge: several entries become one. forget: the entries go.')),
  ids: pipe(array(idSchema), minLength(1), description('The general entries that the change replaces or removes: one to rewrite, two or more to merge.')),
  description: pipe(nullable(pipe(string(), maxLength(DESCRIPTION_LIMIT))), description('The index line of the new entry. Null to forget.')),
  body: pipe(nullable(pipe(string(), maxLength(BODY_LIMIT))), description('The new fact. Null to forget.')),
})

const changeGeneralParameters = strictObject({
  changes: pipe(array(generalChangeSchema), minLength(1), description('Every change in one request, so the owner decides once.')),
})

/**
 * The memory part of a run's prompt: how to use memory, and the index of the run's persona.
 * The index changes only when an entry changes, so it stays in the cacheable prefix.
 */
export function composeMemoryPrompt(index: string, options: { approvals?: boolean, recipes?: boolean } = {}) {
  return [
    '',
    '',
    'Long-term memory. You keep it yourself. Each index line gives the id of one remembered fact, and states the fact or when it matters.',
    `Read entries with ${READ_MEMORY_TOOL_NAME} when they matter for your reply. An index line that already states the fact needs no read.`,
    `Save with ${WRITE_MEMORY_TOOL_NAME} only when someone asks you to remember something, or states a lasting fact. Most turns save nothing.`,
    'One fact per entry. To update an entry, write it with its id instead of adding a near copy. Never save what a recipe already holds, your own rules, codes, passwords, or secrets.',
    ...(options.recipes ? [`How you act or answer from now on, always or when something happens, is a recipe and no memory. Propose it with ${PROPOSE_RECIPE_TOOL_NAME}.`] : []),
    `Forget an entry by its id with ${FORGET_MEMORY_TOOL_NAME} when it turns out wrong or someone asks.`,
    options.approvals
      ? `General entries belong to the owner. To rewrite, merge, or forget them, ask with ${CHANGE_GENERAL_MEMORY_TOOL_NAME}. To make your own entries general, so every character knows them, ask with ${SHARE_MEMORY_TOOL_NAME}. Put every entry of a request in one call, because each call shows one card to the owner and waits. Nothing changes until the owner approves, and the result tells you the decision.`
      : 'General entries belong to the owner, so you cannot change or forget them.',
    index ? `Memory index:\n${index}` : 'The memory index is empty.',
  ].join('\n')
}

/** What the memory tools change. The caller binds them to the run's character card. */
interface CreateMemoryToolsOptions {
  read: (id: string) => MemoryEntry | undefined
  write: (entry: MemoryWrite) => Promise<MemoryEntry | undefined>
  forget: (id: string) => Promise<boolean>
}

/** Creates the memory tools for one run. The run reads its card's memories and the general ones, and changes only its card's. */
export async function createMemoryTools(options: CreateMemoryToolsOptions): Promise<ExecutableTool[]> {
  return [
    tool({
      name: READ_MEMORY_TOOL_NAME,
      description: 'Read long-term memory entries by their index ids.',
      inputSchema: await toJsonSchema(readParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(readParameters, rawInput)
        if (!parsed.success)
          return 'Give at least one entry id from the memory index.'
        return parsed.output.ids.map((id) => {
          const entry = options.read(id)
          return entry ? `${entry.id} (${entry.persona ? 'yours' : 'general'}): ${entry.body}` : `No memory entry with id "${id}".`
        }).join('\n')
      },
    }),
    tool({
      name: WRITE_MEMORY_TOOL_NAME,
      description: 'Save or update lasting facts in long-term memory, one entry per fact.',
      inputSchema: await toJsonSchema(writeParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(writeParameters, rawInput, { abortEarly: true })
        if (!parsed.success)
          return `No memories saved. ${writeProblem(parsed.issues[0])}`
        const lines: string[] = []
        for (const input of parsed.output.entries) {
          const entry = await options.write({ id: input.id ?? undefined, description: input.description, body: input.body })
          lines.push(entry ? `Saved memory "${entry.id}".` : 'Memory not saved: it needs a body.')
        }
        return lines.join('\n')
      },
    }),
    tool({
      name: FORGET_MEMORY_TOOL_NAME,
      description: 'Forget one long-term memory entry.',
      inputSchema: await toJsonSchema(forgetParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput) => {
        const parsed = safeParse(forgetParameters, rawInput)
        return parsed.success && await options.forget(parsed.output.id) ? `Forgot memory "${parsed.output.id}".` : 'No memory entry with that id.'
      },
    }),
  ]
}

/** What the approval tools read and change. The caller binds them to the run's character card. */
interface CreateMemoryApprovalToolsOptions {
  /** An entry that the run can see: one of its own, or a general one. */
  read: (id: string) => MemoryEntry | undefined
  /** The name of the character card that owns an entry, for the card. */
  nameOf: (persona: string) => string
  /** Makes an entry general, after the owner allowed it. */
  makeGeneral: (id: string) => Promise<void>
  /** Changes general entries, after the owner allowed it. */
  changeGeneral: (changes: Array<{ ids: string[], description: string | null, body: string | null }>) => Promise<void>
}

/** The problems of one requested change of general entries, or none. */
function problemsOfChange(change: { action: 'rewrite' | 'merge' | 'forget', ids: string[], description: string | null, body: string | null }, read: (id: string) => MemoryEntry | undefined) {
  const problems = change.ids.flatMap((id) => {
    const entry = read(id)
    if (!entry)
      return [`No memory entry with id "${id}".`]
    return entry.persona ? [`"${id}" is your own entry. Change it with ${WRITE_MEMORY_TOOL_NAME} or ${FORGET_MEMORY_TOOL_NAME}.`] : []
  })
  if (change.action === 'rewrite' && change.ids.length !== 1)
    problems.push('A rewrite changes exactly one entry.')
  if (change.action === 'merge' && change.ids.length < 2)
    problems.push('A merge needs two or more entries.')
  if (change.action !== 'forget' && (!change.description?.trim() || !change.body?.trim()))
    problems.push(`A ${change.action} needs a description and a body.`)
  return problems
}

/** When the fact was said or saved, as the memory page writes it. */
function timeOf(entry: MemoryEntry): ApprovalText {
  return {
    textKey: entry.date ? 'settings.pages.modules.memory-long-term.memories.said-on' : 'settings.pages.modules.memory-long-term.memories.saved-on',
    params: { date: { date: entry.date ?? entry.updatedAt } },
  }
}

/** The card of a share: one unit for each entry, with its text, its character, and its time. */
function shareRequestOf(entries: MemoryEntry[], nameOf: (persona: string) => string): ApprovalRequest {
  return {
    kind: 'memory-share',
    labels: {
      titleKey: 'stage.chat.reply-approval.memory-share.title',
      approveKey: 'stage.chat.reply-approval.memory-share.approve',
      rejectKey: 'stage.chat.reply-approval.memory-share.reject',
    },
    units: entries.map(entry => ({
      rows: [{
        text: entry.description,
        body: entry.body !== entry.description ? entry.body : undefined,
        details: [{ textKey: 'stage.chat.reply-approval.memory-share.from', params: { name: nameOf(entry.persona ?? ''), time: timeOf(entry) } }],
      }],
    })),
  }
}

/**
 * The card of a change of general entries: one unit for each change. It keeps the entries as they are now, so the card
 * still shows them after the change removed them.
 */
function changeRequestOf(changes: Array<{ action: 'rewrite' | 'merge' | 'forget', ids: string[], description: string | null, body: string | null }>, read: (id: string) => MemoryEntry | undefined): ApprovalRequest {
  return {
    kind: 'memory-change',
    labels: {
      titleKey: 'stage.chat.reply-approval.memory-change.title',
      approveKey: 'stage.chat.reply-approval.memory-change.approve',
      rejectKey: 'stage.chat.reply-approval.memory-change.reject',
    },
    units: changes.map((change) => {
      const description = change.action === 'forget' ? undefined : change.description?.trim()
      const body = change.action === 'forget' ? undefined : change.body?.trim()
      return {
        rows: [{
          tag: {
            textKey: change.action === 'rewrite'
              ? 'stage.chat.reply-approval.memory-change.rewrite'
              : change.action === 'merge' ? 'stage.chat.reply-approval.memory-change.merge' : 'stage.chat.reply-approval.memory-change.forget',
          },
          before: change.ids.map(id => read(id)?.description ?? id),
          text: description,
          body: body && body !== description ? body : undefined,
        }],
      }
    }),
  }
}

/**
 * Creates the tools that ask the owner to allow a change that the run cannot make alone: sharing one of its own entries
 * with every character, and changing general entries.
 *
 * A call shows an approval card and waits there. The tool makes the change only when the owner approves on the card,
 * and its result tells the model the decision, so the reply goes on in the same turn.
 *
 * Use when:
 * - The run is the owner's own conversation, where the owner sees and answers the card.
 */
export async function createMemoryApprovalTools(options: CreateMemoryApprovalToolsOptions): Promise<ExecutableTool[]> {
  return [
    tool({
      name: SHARE_MEMORY_TOOL_NAME,
      description: 'Ask the owner to make your own memory entries general, so every character knows them. Put every entry to share in one call: the owner sees one card. The call waits for the owner.',
      inputSchema: await toJsonSchema(shareParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const toolCallId = executeOptions?.callId ?? ''
        const abortSignal = executeOptions?.signal
        const parsed = safeParse(shareParameters, rawInput)
        if (!parsed.success)
          return approvalProblems(['Give the ids of your own entries from the memory index.'])
        const ids = parsed.output.ids
        const problems = [
          ...ids.flatMap((id) => {
            const entry = options.read(id)
            if (!entry)
              return [`No memory entry with id "${id}".`]
            return entry.persona ? [] : [`"${id}" is already general.`]
          }),
          ...(new Set(ids).size === ids.length ? [] : ['Give each id once.']),
        ]
        if (problems.length)
          return approvalProblems(problems)
        const request = shareRequestOf(ids.map(id => options.read(id)!), options.nameOf)
        const decision = await requestApproval(toolCallId, request, abortSignal)
        // The owner can leave single entries out. An entry that the owner removed or shared in Settings while the card
        // waited stays as it is.
        const allowed = keptUnits(decision, ids.length).map(index => ids[index]!).filter(id => Boolean(options.read(id)?.persona))
        for (const id of allowed)
          await options.makeGeneral(id)
        return approvalSettled(toolCallId, decision, allowed.length === ids.length
          ? 'Every entry is general now, so every character knows them.'
          : allowed.length ? `Only these entries are general now: ${allowed.join(', ')}.` : 'No entry became general.')
      },
    }),
    tool({
      name: CHANGE_GENERAL_MEMORY_TOOL_NAME,
      description: 'Ask the owner to rewrite, merge, or forget general memory entries. The call waits for the owner. Every character reads these entries, and a change cannot be undone.',
      inputSchema: await toJsonSchema(changeGeneralParameters) as JSONSchema7,
      strict: true,
      execute: async (rawInput, executeOptions) => {
        const toolCallId = executeOptions?.callId ?? ''
        const abortSignal = executeOptions?.signal
        const parsed = safeParse(changeGeneralParameters, rawInput)
        if (!parsed.success)
          return approvalProblems(['Each change needs an action, the ids of general entries, and a description and a body, or nulls to forget.'])
        const changes = parsed.output.changes
        const ids = changes.flatMap(change => change.ids)
        const problems = [
          ...changes.flatMap(change => problemsOfChange(change, options.read)),
          ...(new Set(ids).size === ids.length ? [] : ['Each entry can be in one change only.']),
        ]
        if (problems.length)
          return approvalProblems(problems)
        const request = changeRequestOf(changes, options.read)
        const decision = await requestApproval(toolCallId, request, abortSignal)
        // The owner can leave single changes out. A change whose entries the owner removed in Settings while the card
        // waited is not made, so a merge never adds an entry without its sources.
        const kept = keptUnits(decision, changes.length).map(index => changes[index]!)
        const general = (id: string) => {
          const entry = options.read(id)
          return entry !== undefined && !entry.persona
        }
        const allowed = kept.filter(change => change.ids.every(general))
        if (allowed.length)
          await options.changeGeneral(allowed.map(change => ({ ids: change.ids, description: change.action === 'forget' ? null : change.description, body: change.action === 'forget' ? null : change.body })))
        const places = (list: typeof changes) => list.map(change => changes.indexOf(change) + 1).join(', ')
        const gone = kept.filter(change => !allowed.includes(change))
        return approvalSettled(toolCallId, decision, [
          allowed.length === changes.length ? 'Every change is made.' : allowed.length ? `Only these changes are made, by their place in your list: ${places(allowed)}.` : 'No change is made.',
          gone.length ? `These changes are not made, because their entries are gone: ${places(gone)}.` : '',
        ].filter(Boolean).join(' '))
      },
    }),
  ]
}
