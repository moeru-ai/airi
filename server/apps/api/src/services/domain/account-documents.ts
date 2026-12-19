import type { Database } from '../../libs/db'
import type { EnvelopeCrypto } from '../../utils/envelope-crypto'
import type { FieldSyncSecrets, FieldSyncStore, PushedField } from './field-sync'

import { Buffer } from 'node:buffer'

import { createBadRequestError } from '@proj-airi/backend-shared/http'
import { settingDocumentIds } from '@proj-airi/server-sdk-shared'

import * as v from 'valibot'

import { accountRecipeFields, accountRecipes, accountSettingFields, accountSettings, accountToolCardFields, accountToolCards } from '../../schemas/account-documents'
import { createFieldSyncStore } from './field-sync'
import { migrateProviderConfigs } from './providers'

/** `/<part>` or `/<part>/<part>`. The client owns the meaning of each part. */
const FIELD_KEY_PATTERN = /^(?:\/[\w.:~-]{1,128}){1,4}$/

/** A client-made id: a nanoid, a UUID, or a slug. */
const DocumentIdSchema = v.pipe(v.string(), v.regex(/^[\w-]{1,64}$/))
const SettingDocumentIdSchema = v.picklist(settingDocumentIds)

const DAY_MS = 24 * 60 * 60 * 1000

/** What one kind of document accepts, and how much of it one account keeps. */
interface DocumentKindRules {
  documentId: v.GenericSchema<string>
  /** The largest field value, as JSON text. */
  maxValueBytes: number
  limits: { maxDocuments: number, maxBytes: number }
  history: { revisionsPerKey: number, deletedDocumentRetentionMs: number, maxHistoryBytes: number }
}

/**
 * Checks the document id and the shape of each field. The store keeps values as opaque JSON, and the client owns
 * their meaning, so the server checks only the bounds.
 */
function validatorOf(rules: DocumentKindRules) {
  return (fields: PushedField[], documentId: string) => {
    if (!v.is(rules.documentId, documentId))
      throw createBadRequestError('Invalid document id', 'INVALID_REQUEST', [documentId])
    const invalid = fields
      .filter(field => !FIELD_KEY_PATTERN.test(field.key)
        || (!('removed' in field) && Buffer.byteLength(JSON.stringify(field.value)) > rules.maxValueBytes))
      .map(field => field.key)
    if (invalid.length > 0)
      throw createBadRequestError('Invalid field', 'INVALID_REQUEST', invalid)
  }
}

/**
 * Settings change often, for example a slider. Five past values cover an undo, and the history of all settings
 * fits in a few megabytes.
 */
const SETTING_RULES: DocumentKindRules = {
  documentId: SettingDocumentIdSchema,
  maxValueBytes: 64 * 1024,
  limits: { maxDocuments: settingDocumentIds.length, maxBytes: 2 * 1024 * 1024 },
  history: { revisionsPerKey: 5, deletedDocumentRetentionMs: 30 * DAY_MS, maxHistoryBytes: 8 * 1024 * 1024 },
}

/** A recipe holds its steps and prompts as text. A few hundred recipes cover a heavy user. */
const RECIPE_RULES: DocumentKindRules = {
  documentId: DocumentIdSchema,
  maxValueBytes: 256 * 1024,
  limits: { maxDocuments: 500, maxBytes: 16 * 1024 * 1024 },
  history: { revisionsPerKey: 20, deletedDocumentRetentionMs: 30 * DAY_MS, maxHistoryBytes: 32 * 1024 * 1024 },
}

/** A saved tool card holds the layout that a model made. Its value can be larger than a recipe step. */
const TOOL_CARD_RULES: DocumentKindRules = {
  documentId: DocumentIdSchema,
  maxValueBytes: 512 * 1024,
  limits: { maxDocuments: 500, maxBytes: 32 * 1024 * 1024 },
  history: { revisionsPerKey: 10, deletedDocumentRetentionMs: 30 * DAY_MS, maxHistoryBytes: 64 * 1024 * 1024 },
}

function optionsOf(rules: DocumentKindRules) {
  return { validate: validatorOf(rules), limits: rules.limits, history: rules.history }
}

const SETTING_FIELD_MODEL_NAME = 'account-setting-fields'

/** Returns the envelope AAD that binds the sealed value of a setting field to its account, document, and key. */
export function settingFieldAad(ownerId: string, documentId: string, key: string) {
  return { modelName: SETTING_FIELD_MODEL_NAME, keyEntryId: `${ownerId}:${documentId}:${key}` }
}

/** Seals secret settings with the envelope key that also seals the upstream keys of the router. */
function settingSecrets(envelopeCrypto: EnvelopeCrypto): FieldSyncSecrets {
  return {
    seal: (ownerId, documentId, key, value) => envelopeCrypto.encryptKey(JSON.stringify(value), settingFieldAad(ownerId, documentId, key)),
    open: (ownerId, documentId, key, sealed) => JSON.parse(envelopeCrypto.decryptKey(sealed, settingFieldAad(ownerId, documentId, key)).toString('utf8')) as unknown,
  }
}

/**
 * Stores the settings that a user synchronizes between devices. One document for each sync group.
 *
 * Secret settings are sealed fields. Before the first request of an account, the provider connections of
 * `user_provider_configs` move into the `providers` document.
 */
export function createAccountSettingService(db: Database, envelopeCrypto: EnvelopeCrypto): FieldSyncStore {
  const store: FieldSyncStore = createFieldSyncStore(db, { documents: accountSettings, fields: accountSettingFields }, {
    ...optionsOf(SETTING_RULES),
    sync: { category: 'setting' },
    secrets: settingSecrets(envelopeCrypto),
    prepare: ownerId => migrateProviderConfigs(db, envelopeCrypto, store, ownerId),
  })
  return store
}

/** Stores the recipes that a user synchronizes between devices. */
export function createAccountRecipeService(db: Database) {
  return createFieldSyncStore(db, { documents: accountRecipes, fields: accountRecipeFields }, {
    ...optionsOf(RECIPE_RULES),
    sync: { category: 'recipe' },
  })
}

/** Stores the saved tool cards that a user synchronizes between devices. */
export function createAccountToolCardService(db: Database) {
  return createFieldSyncStore(db, { documents: accountToolCards, fields: accountToolCardFields }, {
    ...optionsOf(TOOL_CARD_RULES),
    sync: { category: 'tool-card' },
  })
}
