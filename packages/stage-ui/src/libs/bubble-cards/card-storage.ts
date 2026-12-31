import type { CardScript, CardStorageDeclaration } from './script'

/** A stored value with the version of the module that wrote it. */
export interface StoredRecipeValue {
  value: unknown
  version: number
}

/**
 * Whether a module can read a stored value, from its declaration alone. `version` is the one that wrote the value. A
 * migrate can still fail on the value itself. See {@link readStored}.
 */
export function readsStorage(declared: CardStorageDeclaration | undefined, version: number): boolean {
  return Boolean(declared && (declared.version === version || declared.migrates))
}

/**
 * The stored value as the cards of a module read it, or `undefined` when they cannot. The migrate of a module runs for a
 * value of another version, and one that throws cannot read it.
 */
export function readStored(script: CardScript, record: StoredRecipeValue): { value: unknown } | undefined {
  const declared = script.storage()
  if (!declared || !readsStorage(declared, record.version))
    return undefined
  if (declared.version === record.version)
    return { value: record.value }
  const migrated = script.migrate(record.value, record.version)
  return 'value' in migrated ? migrated : undefined
}

/**
 * The storage of a recipe as its cards read it: the stored value when the module declares the version that wrote it,
 * the value that `storage.migrate` makes from an older one, or `null`. A module without a storage, a value of another
 * version that the module cannot migrate, and a migrate that throws all read as `null`, so a card starts empty instead
 * of reading a shape that it does not know.
 *
 * @example
 * storedFor(script, { value: { days: 3 }, version: 1 })
 * // => { days: 3 } for a module that declares `storage = { version: 1 }`
 */
export function storedFor(script: CardScript, record: StoredRecipeValue | undefined): unknown {
  const read = record && readStored(script, record)
  return read ? read.value : null
}
