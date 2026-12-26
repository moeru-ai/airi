import type { MemoryEntry, MemoryRevision } from '../types/memory'

import { RECIPE_PERMISSION_KINDS, repeatedPermissionKinds } from '@proj-airi/core-agent'
import { turboLaneSchema } from '@proj-airi/stage-shared/terminal-approval'

import * as v from 'valibot'

import { memoryIdSchema, memoryValueSchema } from '../libs/memory-sync/protocol'
import { reasoningLevelsSchema } from '../stores/modules/consciousness-settings'

const memorySourceSchema = v.strictObject({
  sessionId: v.pipe(v.string(), v.minLength(1)),
  messageId: v.pipe(v.string(), v.minLength(1)),
  task: v.optional(v.boolean()),
  quote: v.optional(v.string()),
})

const memoryRevisionSchema = v.strictObject({
  description: v.string(),
  body: v.pipe(v.string(), v.trim(), v.minLength(1)),
  updatedAt: v.pipe(v.number(), v.integer(), v.minValue(0)),
  date: v.optional(v.pipe(v.string(), v.isoDate())),
  source: v.optional(memorySourceSchema),
  requestSource: v.optional(memorySourceSchema),
})

const memoryEntrySchema = v.strictObject({
  ...memoryRevisionSchema.entries,
  id: memoryIdSchema,
  mergedIds: memoryValueSchema.entries.mergedIds,
  persona: v.optional(v.string()),
  disabled: v.optional(v.boolean()),
  history: v.optional(v.array(memoryRevisionSchema)),
})

export const memoryStateSchema = v.pipe(
  v.strictObject({
    enabled: v.boolean(),
    entries: v.array(memoryEntrySchema),
  }),
  v.check((state) => {
    const seen = new Set<string>()
    return state.entries.every(({ id }) => {
      if (seen.has(id))
        return false
      seen.add(id)
      return true
    })
  }),
)

/**
 * Only a matching local revision can supply evidence for a restored memory.
 * Session and message IDs from an external file cannot authorize a change to an unrelated chat.
 */
export function memoryForImport(value: unknown, local: readonly MemoryEntry[]) {
  const state = v.parse(memoryStateSchema, value)
  const stored = new Map(local.filter(entry => !entry.erasurePending).map(entry => [entry.id, entry]))
  for (const entry of state.entries) {
    const current = stored.get(entry.id)
    if (current && current.persona !== entry.persona)
      throw new Error('A memory in this backup belongs to another character.')

    // Erasing a merged memory also erases its earlier IDs. Only local records establish that link.
    if (current?.mergedIds)
      entry.mergedIds = [...current.mergedIds]
    else
      delete entry.mergedIds

    // A merge can join revisions from the same batch with identical timestamps.
    const revisions = current && Map.groupBy<number, MemoryRevision>([current, ...(current.history ?? [])], item => item.updatedAt)
    for (const revision of [entry, ...(entry.history ?? [])]) {
      const matches = revisions?.get(revision.updatedAt)?.filter(saved =>
        saved.body === revision.body && saved.description === revision.description && saved.date === revision.date)
      for (const key of ['source', 'requestSource'] as const) {
        const incoming = revision[key]
        const saved = matches?.find(({ [key]: source }) => {
          if (!incoming)
            return matches.length === 1
          return source?.sessionId === incoming.sessionId && source.messageId === incoming.messageId && source.task === incoming.task
        })?.[key]
        if (saved)
          revision[key] = { ...saved }
        else
          delete revision[key]
      }
    }
  }
  return state
}

export const recipeDecisionActionSchema = v.variant('kind', [
  v.strictObject({ kind: v.literal('stay-quiet') }),
  v.strictObject({ kind: v.literal('hint'), text: v.string() }),
  v.strictObject({ kind: v.literal('recipe'), recipeId: v.string() }),
])

export const recipeDecisionQuestionSchema = v.union([
  v.strictObject({
    type: v.literal('noul'),
    instructions: v.string(),
    criteria: v.strictObject({ true: v.string(), false: v.string() }),
  }),
  v.strictObject({
    type: v.literal('choice'),
    instructions: v.string(),
    criteria: v.record(v.string(), v.string()),
  }),
])

/** A card of a recipe: the name of its script in the module, and an example part. */
export const recipeCardSchema = v.strictObject({
  name: v.string(),
  example: v.strictObject({ data: v.unknown(), text: v.string() }),
})

/** The cards of a recipe. The chat registers each card by its name, so two cards of one recipe cannot share a name. */
export const recipeCardsSchema = v.pipe(
  v.array(recipeCardSchema),
  v.check(cards => new Set(cards.map(card => card.name)).size === cards.length, 'Two cards of a recipe share a name.'),
)

/** A capability that the code of a recipe uses. `allowed` stays on this device and never goes into a file. */
export const recipePermissionSchema = v.strictObject({
  kind: v.picklist(RECIPE_PERMISSION_KINDS),
  purpose: v.string(),
  allowed: v.optional(v.boolean()),
})

/** The fields that say what a recipe does. A change that waits keeps them twice: as it is, and as its recipe was. */
const recipeContentEntries = {
  name: v.string(),
  description: v.string(),
  instructions: v.string(),
  decision: v.optional(v.strictObject({
    question: recipeDecisionQuestionSchema,
    actions: v.record(v.string(), recipeDecisionActionSchema),
  })),
  keywords: v.array(v.string()),
  background: v.optional(v.boolean()),
  module: v.optional(v.string()),
  cards: v.optional(recipeCardsSchema),
  permissions: v.optional(v.pipe(v.array(recipePermissionSchema), v.check(list => repeatedPermissionKinds(list).length === 0, 'A recipe declares a capability twice. Each capability has one purpose.'))),
}

const recipeSchema = v.strictObject({
  ...recipeContentEntries,
  keepsSessionMode: v.optional(v.array(turboLaneSchema)),
  id: v.string(),
  source: v.picklist(['user', 'model', 'imported']),
  enabled: v.boolean(),
  enabledId: v.optional(v.string()),
  approved: v.boolean(),
  replaces: v.optional(v.string()),
  base: v.optional(v.strictObject(recipeContentEntries)),
})

export const recipesStateSchema = v.strictObject({
  recipes: v.array(recipeSchema),
  // NOTICE:
  // Module settings of version 1 carry `proposalsEnabled`, a switch for recipe proposals.
  // The switch is gone, as every proposal waits for approval.
  // The recipes owner in `use-data-maintenance.ts` drops the field of an old file.
  // Remove it when module settings move to version 2.
  proposalsEnabled: v.optional(v.boolean()),
})

const finiteNumber = v.pipe(v.number(), v.finite())

const speechVoiceSchema = v.strictObject({
  id: v.string(),
  name: v.string(),
  provider: v.string(),
  recommendedFor: v.optional(v.array(v.string())),
  compatibleModels: v.optional(v.array(v.string())),
  description: v.optional(v.string()),
  gender: v.optional(v.string()),
  deprecated: v.optional(v.boolean()),
  previewURL: v.optional(v.string()),
  languages: v.array(v.strictObject({ code: v.string(), title: v.string() })),
})

export const moduleSettingsSchemas = {
  memory: memoryStateSchema,
  recipes: recipesStateSchema,
  hearing: v.strictObject({
    activeTranscriptionProvider: v.string(),
    activeTranscriptionModel: v.string(),
    activeCustomModelName: v.string(),
    inputMode: v.picklist(['always-on', 'push-to-talk', 'wake-word']),
    autoSendEnabled: v.boolean(),
    autoSendDelay: finiteNumber,
    confidenceThreshold: finiteNumber,
    rephraseEnabled: v.boolean(),
    endJudgeEnabled: v.boolean(),
    speakerRecognitionEnabled: v.boolean(),
    rephraseProvider: v.string(),
    rephraseModel: v.string(),
  }),
  homeAssistant: v.strictObject({
    enabled: v.boolean(),
    exposureMode: v.picklist(['all', 'allow', 'deny']),
    allowedEntities: v.array(v.string()),
    deniedEntities: v.array(v.string()),
  }),
  speech: v.strictObject({
    activeSpeechProvider: v.string(),
    activeSpeechModel: v.string(),
    // An absent voice clears the destination value during restore.
    activeSpeechVoice: v.optional(speechVoiceSchema, () => undefined),
    activeSpeechVoiceId: v.string(),
    pitch: finiteNumber,
    rate: finiteNumber,
    ssmlEnabled: v.boolean(),
  }),
  consciousness: v.strictObject({
    activeProvider: v.string(),
    activeModel: v.string(),
    customModelName: v.string(),
    temperature: finiteNumber,
    topP: finiteNumber,
  }),
  consciousnessSettings: v.strictObject({
    reasoning: v.boolean(),
    // A file from before the levels has none, and every model then follows `reasoning`.
    reasoningLevels: v.optional(reasoningLevelsSchema, () => ({})),
    temperatureEnabled: v.boolean(),
    topPEnabled: v.boolean(),
  }),
  webSearch: v.strictObject({ enabled: v.boolean(), apiKey: v.string() }),
  discord: v.strictObject({ enabled: v.boolean(), token: v.string() }),
  factorio: v.strictObject({ enabled: v.boolean(), serverAddress: v.string(), serverPort: v.nullable(finiteNumber), username: v.string() }),
}

export const moduleSettingsSchema = v.strictObject({
  format: v.literal('airi-module-settings'),
  version: v.literal(1),
  data: v.strictObject(moduleSettingsSchemas),
})
