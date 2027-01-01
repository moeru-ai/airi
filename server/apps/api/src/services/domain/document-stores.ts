import type { DocumentSyncCategory } from '@proj-airi/server-sdk-shared'

import type { Database } from '../../libs/db'
import type { EnvelopeCrypto } from '../../utils/envelope-crypto'
import type { FieldSyncStore } from './field-sync'

import { createAccountRecipeService, createAccountSettingService, createAccountToolCardService, createAccountVoiceService } from './account-documents'
import { createCharacterCardService } from './character-cards'
import { createCharacterMemoryService } from './character-memories'

/** The store of each field-sync kind of data. The routes, the feed, the pushes, and the account deletion read this map. */
export type DocumentStores = Record<DocumentSyncCategory, FieldSyncStore>

export function createDocumentStores(db: Database, envelopeCrypto: EnvelopeCrypto): DocumentStores {
  return {
    'character-card': createCharacterCardService(db),
    'character-memory': createCharacterMemoryService(db),
    'setting': createAccountSettingService(db, envelopeCrypto),
    'recipe': createAccountRecipeService(db),
    'tool-card': createAccountToolCardService(db),
    'voice': createAccountVoiceService(db),
  }
}

/** The routes of each kind under `/api/v1`, and the name of one document in a "not found" error. */
export const documentRoutes: Record<DocumentSyncCategory, { path: string, documentName: string }> = {
  'character-card': { path: 'character-cards', documentName: 'Card' },
  'character-memory': { path: 'character-memories', documentName: 'Memory Document' },
  'setting': { path: 'settings', documentName: 'Setting Group' },
  'recipe': { path: 'recipes', documentName: 'Recipe' },
  'tool-card': { path: 'tool-cards', documentName: 'Tool Card' },
  'voice': { path: 'voices', documentName: 'Voice' },
}

/** Each kind with its store, in the order of `documentRoutes`. */
export function documentKinds(stores: DocumentStores) {
  return (Object.keys(documentRoutes) as DocumentSyncCategory[]).map(category => ({ category, store: stores[category], ...documentRoutes[category] }))
}
