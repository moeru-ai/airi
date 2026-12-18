import type { CardEffects, CardScript } from './script'

/** A stored value with the version of the module that wrote it. */
export interface StoredRecipeValue {
  value: unknown
  version: number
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
  const storage = script.storage()
  if (!storage || !record)
    return null
  if (record.version === storage.version)
    return record.value
  if (!storage.migrates)
    return null
  const migrated = script.migrate(record.value, record.version)
  return 'value' in migrated ? migrated.value : null
}

/**
 * The storage that the reads after an event see: the value of its `store` for a module that declares a storage, or
 * else the value before. The host keeps a `store` only for such a module, so a list of actions and a check read what
 * the next event reads.
 *
 * @example
 * storedAfter(script, { store: { value: { days: 4 } } }, { days: 3 })
 * // => { days: 4 } for a module that declares a storage, and { days: 3 } for one without
 */
export function storedAfter(script: CardScript, effects: CardEffects | undefined, before: unknown): unknown {
  return effects?.store && script.storage() ? effects.store.value : before
}
