import { RECIPE_PERMISSION_KINDS, repeatedPermissionKinds } from '@proj-airi/core-agent'
import { RecipeTokenSchema } from '@proj-airi/server-sdk-shared'
import { turboLaneSchema } from '@proj-airi/stage-shared/terminal-approval'

import * as v from 'valibot'

import { reasoningLevelsSchema } from '../stores/modules/consciousness-settings'

const memoryEntrySchema = v.strictObject({
  id: v.pipe(v.string(), v.minLength(1)),
  description: v.string(),
  body: v.pipe(v.string(), v.trim(), v.minLength(1)),
  persona: v.optional(v.string()),
  updatedAt: v.number(),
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

/** What a recipe keeps to tell what it is outside the device. See `Recipe` in `@proj-airi/core-agent`. */
export const keptRecipeEntries = {
  signed: v.optional(RecipeTokenSchema),
  renamed: v.optional(v.object({ from: v.string(), to: v.string() })),
  file: v.optional(v.object({ member: v.looseObject({ name: v.string() }), stored: v.string() })),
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
  ...keptRecipeEntries,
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
