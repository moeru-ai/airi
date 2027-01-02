import type { Database } from '../../libs/db'
import type { FieldSyncStore, PushedField } from './field-sync'
import type { MarketReference } from './market-items'

import { createBadRequestError } from '@proj-airi/backend-shared/http'
import { MARKET_SOURCE_KEY, MarketSourceSchema, splitCardFields } from '@proj-airi/server-sdk-shared/v2'

import * as v from 'valibot'

import { characterCardFields, characterCards } from '../../schemas/character-cards'
import { createFieldSyncStore } from './field-sync'
import { createMarketDocumentHome, deriveMarketColumns } from './market-document-home'

/**
 * RFC 6901 JSON Pointer with at least one segment. A `~` must start the escape
 * `~0` or `~1`. The client decodes a key and encodes it again, so a key with
 * another escape would come back as a different key.
 */
const JSON_POINTER_PATTERN = /^(?:\/(?:[^~/]|~[01])*)+$/

const textSchema = v.string()
const textListSchema = v.array(v.string())
// A record schema accepts an array, because an array is an object with string keys.
const recordSchema = v.record(v.string(), v.unknown())
const objectSchema = v.pipe(v.unknown(), v.check(value => !Array.isArray(value) && v.is(recordSchema, value), 'Expected an object'))

/**
 * The shapes of the fields that the client reads without a further check.
 * A value of another shape makes the card fail on every other device. A key
 * that is not in this table accepts any JSON, because cards from other
 * applications carry their own extensions.
 */
const knownFieldSchemas: Record<string, v.GenericSchema> = {
  '/name': textSchema,
  '/version': textSchema,
  '/description': textSchema,
  '/personality': textSchema,
  '/scenario': textSchema,
  '/systemPrompt': textSchema,
  '/postHistoryInstructions': textSchema,
  '/tags': textListSchema,
  '/greetings': textListSchema,
  '/greetingsGroupOnly': textListSchema,
  '/messageExample': v.array(v.array(v.unknown())),
  '/extensions/airi/agents': objectSchema,
  '/extensions/airi/wakeWords': v.array(v.unknown()),
  '/extensions/airi/modules/consciousness': objectSchema,
  '/extensions/airi/modules/vision': objectSchema,
  '/extensions/airi/modules/speech': objectSchema,
  '/extensions/airi/modules/artistry': objectSchema,
  '/extensions/airi/modules/vrm': objectSchema,
  '/extensions/airi/modules/live2d': objectSchema,
  '/extensions/airi/modules/displayModelId': textSchema,
  '/extensions/airi/modules/activeBackgroundId': textSchema,
  [MARKET_SOURCE_KEY]: MarketSourceSchema,
}

function assertCardFields(fields: PushedField[]) {
  const invalid: string[] = []

  for (const field of fields) {
    if (!JSON_POINTER_PATTERN.test(field.key)) {
      invalid.push(field.key)
      continue
    }
    if ('removed' in field)
      continue

    const schema = knownFieldSchemas[field.key]
    if (schema && !v.safeParse(schema, field.value).success)
      invalid.push(field.key)
  }

  if (invalid.length > 0)
    throw createBadRequestError('Invalid card field', 'INVALID_REQUEST', invalid)
}

/**
 * A card is a few kilobytes. A card with a large lorebook can reach a few
 * hundred kilobytes. These limits leave room for heavy use and bound the
 * storage of one account.
 */
const CARD_LIMITS = { maxDocuments: 200, maxBytes: 16 * 1024 * 1024 }

/**
 * No user edits a card often enough to need more than this. The number has no
 * data behind it. Raise it if users ask for deeper history.
 */
const CARD_HISTORY_REVISIONS_PER_KEY = 100

/** How long a deleted card's content stays available for `restoreDeletedCard`. */
const CARD_DELETED_RETENTION_MS = 30 * 24 * 60 * 60 * 1000

/**
 * Bounds the history of one account, current and past content together. Past
 * the limit, the store removes the oldest history first. It never removes
 * the current content of a card, and a push never fails because of this limit.
 */
const CARD_HISTORY_MAX_BYTES = 64 * 1024 * 1024

/** Stores the character cards that a user synchronizes between devices. */
export function createCharacterCardService(db: Database) {
  return createFieldSyncStore(db, { documents: characterCards, fields: characterCardFields }, {
    validate: assertCardFields,
    // A card from the market, written by the server or by a device, is found by its item through the indexed column.
    deriveColumns: deriveMarketColumns,
    sync: { category: 'character-card' },
    limits: CARD_LIMITS,
    history: {
      revisionsPerKey: CARD_HISTORY_REVISIONS_PER_KEY,
      deletedDocumentRetentionMs: CARD_DELETED_RETENTION_MS,
      maxHistoryBytes: CARD_HISTORY_MAX_BYTES,
    },
  })
}

export type CharacterCardService = ReturnType<typeof createCharacterCardService>

const CardContentSchema = v.object({ card: v.record(v.string(), v.unknown()) })

/** The places of a card that name a display model or a background by id. Every other member of the card stays. */
const CardReferencesSchema = v.looseObject({
  extensions: v.looseObject({
    airi: v.looseObject({
      avatarModels: v.optional(v.array(v.looseObject({ displayModelId: v.optional(v.string()) }))),
      modules: v.optional(v.looseObject({ activeBackgroundId: v.optional(v.string()) })),
    }),
  }),
})

/**
 * Moves each place of a market card that names a model or a background of the character to the row of that item in
 * the account. Cloud checked that each such place is built in or named in the references, so a place without a
 * reference keeps its id.
 */
function relinkCard(content: Record<string, unknown>, references: MarketReference[]): Record<string, unknown> {
  const parsed = v.safeParse(v.object({ card: CardReferencesSchema }), content)
  if (!parsed.success)
    return content
  const accountIdOf = (kind: MarketReference['kind'], id: string | undefined) =>
    references.find(reference => reference.kind === kind && reference.localId === id)?.accountId ?? id
  const { airi } = parsed.output.card.extensions
  const { avatarModels, modules } = airi
  return {
    ...content,
    card: {
      ...parsed.output.card,
      extensions: {
        ...parsed.output.card.extensions,
        airi: {
          ...airi,
          ...(avatarModels ? { avatarModels: avatarModels.map(model => ({ ...model, displayModelId: accountIdOf('model', model.displayModelId) })) } : {}),
          ...(modules ? { modules: { ...modules, activeBackgroundId: accountIdOf('background', modules.activeBackgroundId) } } : {}),
        },
      },
    },
  }
}

/**
 * Where a market character goes in the account: one card. Getting a newer version replaces the whole card, so the
 * card holds exactly the content of the version.
 */
export function createCharacterCardMarketHome(db: Database, cards: FieldSyncStore) {
  return createMarketDocumentHome(db, {
    store: cards,
    documents: characterCards,
    relink: relinkCard,
    fieldsOf: (acquisition) => {
      const content = v.safeParse(CardContentSchema, acquisition.content)
      return content.success ? splitCardFields(content.output.card) : undefined
    },
  })
}
