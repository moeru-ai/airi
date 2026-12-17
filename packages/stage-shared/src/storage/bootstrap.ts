import type { LocalProfile } from './client-db'
import type { V0MigrationOptions, V0MigrationResult } from './migrator'

import {
  BLOBS_DB_NAME,
  closeAllClientDatabases,
  deleteIndexedDatabaseByName,
  deleteProfileDatabase,
  DEVICE_DB_NAME,
  isIndexedDbAvailable,
} from './client-db'
import { flushEntityCacheWrites, hydrateEntityCaches, resetEntityCaches } from './entity-cache'
import { migrateV0ToV1 } from './migrator'
import { schedulePersistentStorageRequest } from './persistence'
import {
  hydrateProfilesFromDevice,
  listLocalProfiles,
  resetProfilesMemoryForTesting,
} from './profiles'
import {
  flushClientStorageWrites,
  hydrateSettingsRuntime,
  resetModelScopedSettingsForTesting,
  resetSettingsRuntimeCache,
} from './settings-runtime'

export interface BootstrapClientStorageResult {
  profile: LocalProfile
  migration: V0MigrationResult
}

let bootstrapPromise: Promise<BootstrapClientStorageResult> | null = null

/**
 * Initializes the unified 3-database client storage (`device`, `blobs`, `profile-<id>`):
 * 1. Hydrates the profile registry and active profile pointer from `device`.
 * 2. Runs the idempotent `v0 -> v1` migrator if this device has not migrated yet.
 * 3. Hydrates `device.device_settings`, `profile-<id>.settings`, `characters`, and `tool_cards` into memory for synchronous reads.
 * 4. Schedules the persistent storage request for the first user interaction.
 */
export async function bootstrapClientStorage(options?: V0MigrationOptions): Promise<BootstrapClientStorageResult> {
  if (bootstrapPromise)
    return await bootstrapPromise

  bootstrapPromise = (async () => {
    let profile = await hydrateProfilesFromDevice()
    // The splash of the page reads this attribute. While it is set, the splash says that the data is being updated,
    // and the time does not count toward its start timeout.
    const root = globalThis.document?.documentElement
    const migration = await migrateV0ToV1(profile.id, {
      ...options,
      onMoveStart: () => {
        root?.setAttribute('data-boot-phase', 'migrating')
        options?.onMoveStart?.()
      },
    }).finally(() => root?.removeAttribute('data-boot-phase'))
    // The migrator can bind the initial profile and add a profile for each other account.
    if (migration.migrated)
      profile = await hydrateProfilesFromDevice()

    await Promise.all([
      hydrateSettingsRuntime(profile.id),
      hydrateEntityCaches(profile.id),
    ])

    // The profile databases now hold the data of the user. Ask the browser not to evict them when the disk is low.
    schedulePersistentStorageRequest()

    return { profile, migration }
  })()

  try {
    return await bootstrapPromise
  }
  catch (error) {
    bootstrapPromise = null
    throw error
  }
}

/** Flushes all pending IndexedDB writes across settings and cached entity stores. */
export async function flushAllClientStorage(): Promise<void> {
  await Promise.all([
    flushClientStorageWrites(),
    flushEntityCacheWrites(),
  ])
}

/**
 * Fast synchronous in-memory storage reset for Vitest `beforeEach` hooks.
 * Assigns a fresh isolated 12-character profile ID so each test runs against its own clean caches and `profile-<id>` DB.
 */
export function resetClientStorageMemoryForTesting(): LocalProfile {
  bootstrapPromise = null
  const profile = resetProfilesMemoryForTesting()
  resetSettingsRuntimeCache(profile.id)
  resetEntityCaches()
  resetModelScopedSettingsForTesting()
  return profile
}

/**
 * Tears down and recreates a clean in-memory + IndexedDB client storage state for isolated unit and browser tests.
 */
export async function resetClientStorageForTesting(options?: {
  deleteDatabases?: boolean
  bootstrap?: boolean
}): Promise<LocalProfile> {
  bootstrapPromise = null
  await flushAllClientStorage()

  const knownProfileIds = listLocalProfiles().map(profile => profile.id)
  resetSettingsRuntimeCache(null)
  resetEntityCaches()
  resetModelScopedSettingsForTesting()

  if (options?.deleteDatabases !== false && isIndexedDbAvailable()) {
    closeAllClientDatabases()
    await Promise.all([
      deleteIndexedDatabaseByName(DEVICE_DB_NAME),
      deleteIndexedDatabaseByName(BLOBS_DB_NAME),
      ...knownProfileIds.map(id => deleteProfileDatabase(id)),
    ])
  }

  if (options?.bootstrap === false)
    return resetProfilesMemoryForTesting()

  if (isIndexedDbAvailable()) {
    const result = await bootstrapClientStorage()
    return result.profile
  }

  const profile = resetProfilesMemoryForTesting()
  resetSettingsRuntimeCache(profile.id)
  resetEntityCaches()
  return profile
}
