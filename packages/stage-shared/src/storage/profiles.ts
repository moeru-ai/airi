import type { ObservabilitySet } from 'dexie'

import type { DeviceDatabase, LocalProfile } from './client-db'

import Dexie, { RangeSet } from 'dexie'

import {
  deleteProfileDatabase,
  DEVICE_DB_NAME,
  DEVICE_STORES,
  deviceDatabase,
  generateProfileId,
  isIndexedDbAvailable,
} from './client-db'

export const DEFAULT_PROFILE_DISPLAY_NAME = 'Default'
export const ACTIVE_PROFILE_SETTING_KEY = 'meta/active-profile-id'

export type ProfileReconcileResult
  = | { outcome: 'matched', profile: LocalProfile }
    | { outcome: 'bound', profile: LocalProfile }
    | { outcome: 'switched', profile: LocalProfile, created: boolean }

export type ProfileReloadHandler = () => void | Promise<void>

const profilesMemory = new Map<string, LocalProfile>()
let activeProfileIdMemory: string | null = null
let bootProfileId: string | null = null
let hydratedFromDeviceDb = false
let profileRuntimeEpoch = 0
let reloadHandler: ProfileReloadHandler | null = null
const externalChangeListeners = new Set<() => void>()
/** Profiles that this window writes and that are not committed yet. A registry read keeps them. */
const uncommittedProfileIds = new Set<string>()
/** Writes of the active pointer by this window that are not committed yet. A registry read keeps the local pointer. */
let uncommittedActivePointerWrites = 0
let registryReads: Promise<void> = Promise.resolve()
let listeningToRegistry = false

function normalizeName(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : fallback
}

const PROFILES_PART = `idb://${DEVICE_DB_NAME}/${DEVICE_STORES.profiles}/`
const DEVICE_SETTINGS_PART = `idb://${DEVICE_DB_NAME}/${DEVICE_STORES.deviceSettings}/`

/**
 * Tells whether a mutation changed the registry: a profile, or the pointer to the active profile.
 * Each part lists the changed primary keys of one table. Other device settings change often and do not count.
 */
function changesRegistry(parts: ObservabilitySet): boolean {
  if (PROFILES_PART in parts)
    return true
  const deviceSettings = parts[DEVICE_SETTINGS_PART]
  return deviceSettings !== undefined && RangeSet(deviceSettings).hasKey(ACTIVE_PROFILE_SETTING_KEY)
}

/**
 * Reads the registry again after any window changed it, and tells the listeners.
 * The reads run one after the other, so a later read never applies an older registry.
 */
function handleRegistryMutation(parts: ObservabilitySet): void {
  if (!hydratedFromDeviceDb || !changesRegistry(parts))
    return
  const epoch = profileRuntimeEpoch
  registryReads = registryReads
    .then(async () => {
      const db = deviceDatabase()
      const [rows, activeRow] = await db.transaction('r', db.profiles, db.device_settings, () => Promise.all([
        db.profiles.toArray(),
        db.device_settings.get(ACTIVE_PROFILE_SETTING_KEY),
      ]))
      // A test reset or a full registry reset started meanwhile. This read belongs to the earlier state.
      if (epoch !== profileRuntimeEpoch)
        return
      const storedIds = new Set(rows.map(row => row.id))
      for (const id of [...profilesMemory.keys()]) {
        if (!storedIds.has(id) && !uncommittedProfileIds.has(id))
          profilesMemory.delete(id)
      }
      for (const row of rows) {
        if (!uncommittedProfileIds.has(row.id))
          profilesMemory.set(row.id, row)
      }
      if (uncommittedActivePointerWrites === 0 && typeof activeRow?.value === 'string' && profilesMemory.has(activeRow.value))
        activeProfileIdMemory = activeRow.value
      for (const listener of [...externalChangeListeners])
        listener()
    })
    .catch((error) => {
      console.warn('[client-storage] Failed to read the profile registry:', error)
    })
}

function listenToRegistry(): void {
  if (listeningToRegistry)
    return
  listeningToRegistry = true
  Dexie.on.storagemutated.subscribe(handleRegistryMutation)
}

/** Runs `listener` after any window changed the profiles or the active profile. */
export function onProfilesExternalChange(listener: () => void): () => void {
  externalChangeListeners.add(listener)
  return () => externalChangeListeners.delete(listener)
}

export function registerProfileReloadHandler(handler: ProfileReloadHandler | null): void {
  reloadHandler = handler
}

export async function triggerProfileReload(): Promise<void> {
  await reloadHandler?.()
}

/** Ensures at least one in-memory profile exists so synchronous store creation works even before async bootstrap (for example in Node tests). */
function ensureInMemoryProfile(): LocalProfile {
  if (profilesMemory.size === 0) {
    const now = Date.now()
    const created: LocalProfile = {
      id: generateProfileId(),
      name: DEFAULT_PROFILE_DISPLAY_NAME,
      boundAccountId: null,
      createdAt: now,
      lastUsedAt: now,
    }
    profilesMemory.set(created.id, created)
    activeProfileIdMemory = created.id
    bootProfileId ??= created.id
    return created
  }
  if (!activeProfileIdMemory || !profilesMemory.has(activeProfileIdMemory)) {
    const first = [...profilesMemory.values()][0]
    activeProfileIdMemory = first.id
    bootProfileId ??= first.id
  }
  return profilesMemory.get(activeProfileIdMemory)!
}

/**
 * Reads the registry and the active pointer. An empty registry gets its initial profile in the same transaction.
 *
 * Two windows can start on a new device at the same moment. Separate reads and writes let each window create its
 * own initial profile, and the v0 records then move into one profile while the device opens the other.
 * IndexedDB runs the write transactions on the same stores one after the other, also across windows. So the second
 * window reads the profile that the first window created.
 */
async function readRegistryWithInitialProfile(db: DeviceDatabase): Promise<{ rows: LocalProfile[], activeProfileId: string | null }> {
  return await db.transaction('rw', db.profiles, db.device_settings, async () => {
    const rows = await db.profiles.toArray()
    const activeSetting = await db.device_settings.get(ACTIVE_PROFILE_SETTING_KEY)
    if (rows.length > 0) {
      const activeProfileId = typeof activeSetting?.value === 'string' && activeSetting.value.length > 0 ? activeSetting.value : null
      return { rows, activeProfileId }
    }

    const now = Date.now()
    const initial: LocalProfile = {
      id: generateProfileId(),
      name: DEFAULT_PROFILE_DISPLAY_NAME,
      boundAccountId: null,
      createdAt: now,
      lastUsedAt: now,
    }
    await db.profiles.put(initial)
    await db.device_settings.put(activeProfileRecord(initial.id, now))
    return { rows: [initial], activeProfileId: initial.id }
  })
}

function activeProfileRecord(profileId: string, now: number) {
  return { key: ACTIVE_PROFILE_SETTING_KEY, namespace: 'meta', value: profileId, updatedAt: now }
}

/** Loads all profiles and the active pointer from `device` IndexedDB, creating an initial profile when empty. */
export async function hydrateProfilesFromDevice(): Promise<LocalProfile> {
  if (!isIndexedDbAvailable())
    return ensureInMemoryProfile()

  hydratedFromDeviceDb = true
  listenToRegistry()
  const db = deviceDatabase()
  const { rows, activeProfileId: storedActiveId } = await readRegistryWithInitialProfile(db)

  profilesMemory.clear()
  const seenAccounts = new Set<string>()
  for (const row of rows) {
    const boundAccountId = row.boundAccountId && !seenAccounts.has(row.boundAccountId)
      ? row.boundAccountId
      : null
    if (boundAccountId)
      seenAccounts.add(boundAccountId)
    profilesMemory.set(row.id, { ...row, boundAccountId })
  }

  const active = (storedActiveId ? profilesMemory.get(storedActiveId) : undefined) ?? [...profilesMemory.values()][0]
  activeProfileIdMemory = active.id
  bootProfileId = active.id
  if (storedActiveId !== active.id)
    await db.device_settings.put(activeProfileRecord(active.id, Date.now()))
  return active
}

export function getBootProfileId(): string {
  if (!bootProfileId)
    ensureInMemoryProfile()
  return bootProfileId!
}

export function getStoredActiveProfileId(): string {
  ensureInMemoryProfile()
  return activeProfileIdMemory!
}

export function isActiveProfileStale(): boolean {
  return getStoredActiveProfileId() !== getBootProfileId()
}

export function listLocalProfiles(): LocalProfile[] {
  ensureInMemoryProfile()
  return [...profilesMemory.values()]
}

export function getLocalProfileById(profileId: string): LocalProfile | undefined {
  ensureInMemoryProfile()
  return profilesMemory.get(profileId)
}

export function getLocalProfileByAccountId(accountId: string): LocalProfile | undefined {
  ensureInMemoryProfile()
  return [...profilesMemory.values()].find(profile => profile.boundAccountId === accountId)
}

export function getBootLocalProfile(): LocalProfile {
  ensureInMemoryProfile()
  return profilesMemory.get(getBootProfileId()) ?? ensureInMemoryProfile()
}

async function persistProfile(profile: LocalProfile): Promise<void> {
  if (!hydratedFromDeviceDb || !isIndexedDbAvailable())
    return
  uncommittedProfileIds.add(profile.id)
  try {
    await deviceDatabase().profiles.put(profile)
  }
  finally {
    uncommittedProfileIds.delete(profile.id)
  }
}

/** Stores a profile and makes it the active one in one transaction, so no window reads one without the other. */
async function persistActiveProfile(profile: LocalProfile): Promise<void> {
  if (!hydratedFromDeviceDb || !isIndexedDbAvailable())
    return
  const db = deviceDatabase()
  uncommittedProfileIds.add(profile.id)
  uncommittedActivePointerWrites += 1
  try {
    await db.transaction('rw', db.profiles, db.device_settings, async () => {
      await db.profiles.put(profile)
      await db.device_settings.put(activeProfileRecord(profile.id, Date.now()))
    })
  }
  finally {
    uncommittedProfileIds.delete(profile.id)
    uncommittedActivePointerWrites -= 1
  }
}

export async function createLocalProfile(options: { name?: string, boundAccountId?: string | null } = {}): Promise<LocalProfile> {
  ensureInMemoryProfile()
  const boundAccountId = options.boundAccountId?.trim() || null
  if (boundAccountId) {
    const existing = getLocalProfileByAccountId(boundAccountId)
    if (existing)
      return existing
  }

  const now = Date.now()
  const created: LocalProfile = {
    id: generateProfileId(),
    name: normalizeName(options.name, `Profile ${profilesMemory.size + 1}`),
    boundAccountId,
    createdAt: now,
    lastUsedAt: now,
  }
  profilesMemory.set(created.id, created)
  await persistProfile(created)
  return created
}

export async function renameLocalProfile(profileId: string, name: string): Promise<LocalProfile | undefined> {
  const trimmed = name.trim()
  if (!trimmed)
    return undefined
  const current = profilesMemory.get(profileId)
  if (!current)
    return undefined

  const updated: LocalProfile = { ...current, name: trimmed }
  profilesMemory.set(profileId, updated)
  await persistProfile(updated)
  return updated
}

export async function setActiveLocalProfile(profileId: string): Promise<LocalProfile | undefined> {
  const target = profilesMemory.get(profileId)
  if (!target)
    return undefined

  const updated: LocalProfile = { ...target, lastUsedAt: Date.now() }
  profilesMemory.set(profileId, updated)
  activeProfileIdMemory = profileId
  await persistActiveProfile(updated)
  return updated
}

/**
 * Removes a non-active profile from `device.profiles` and deletes its entire `profile-<id>` database.
 */
export async function deleteLocalProfile(profileId: string): Promise<boolean> {
  ensureInMemoryProfile()
  if (profileId === getBootProfileId() || profileId === activeProfileIdMemory || profilesMemory.size <= 1)
    return false
  if (!profilesMemory.delete(profileId))
    return false

  if (hydratedFromDeviceDb && isIndexedDbAvailable())
    await deviceDatabase().profiles.delete(profileId)
  await deleteProfileDatabase(profileId)
  return true
}

/**
 * Aligns the device's profile registry with a verified signed-in cloud account.
 * Enforces 1:1 mapping between cloud accounts and local profiles on this device.
 */
export async function reconcileAccountProfile(options: {
  accountId: string
  displayName?: string
}): Promise<ProfileReconcileResult> {
  const { accountId, displayName } = options
  const startEpoch = profileRuntimeEpoch
  const currentBootId = getBootProfileId()
  const now = Date.now()

  // Refresh from IndexedDB so concurrent windows observe each other's writes inside the Web Lock.
  if (hydratedFromDeviceDb && isIndexedDbAvailable()) {
    const db = deviceDatabase()
    const rows = await db.profiles.toArray()
    const activeRow = await db.device_settings.get(ACTIVE_PROFILE_SETTING_KEY)
    if (startEpoch !== profileRuntimeEpoch)
      return { outcome: 'matched', profile: getBootLocalProfile() }
    if (rows.length > 0) {
      profilesMemory.clear()
      for (const row of rows)
        profilesMemory.set(row.id, row)
    }
    if (typeof activeRow?.value === 'string' && profilesMemory.has(activeRow.value))
      activeProfileIdMemory = activeRow.value
  }

  ensureInMemoryProfile()

  const switchToAccount = async (): Promise<ProfileReconcileResult> => {
    const existing = getLocalProfileByAccountId(accountId)
    if (existing) {
      const updated = (await setActiveLocalProfile(existing.id)) ?? existing
      return { outcome: 'switched', profile: updated, created: false }
    }
    const created = await createLocalProfile({
      name: normalizeName(displayName, `Profile ${profilesMemory.size + 1}`),
      boundAccountId: accountId,
    })
    await setActiveLocalProfile(created.id)
    return { outcome: 'switched', profile: created, created: true }
  }

  // Another window already switched away from this window's boot profile.
  if (activeProfileIdMemory !== currentBootId) {
    const storedActive = profilesMemory.get(activeProfileIdMemory!)
    if (storedActive?.boundAccountId === accountId)
      return { outcome: 'switched', profile: storedActive, created: false }
    return await switchToAccount()
  }

  const active = profilesMemory.get(currentBootId) ?? ensureInMemoryProfile()
  if (active.boundAccountId === accountId) {
    const updated: LocalProfile = { ...active, lastUsedAt: now }
    profilesMemory.set(updated.id, updated)
    await persistProfile(updated)
    return { outcome: 'matched', profile: updated }
  }

  if (active.boundAccountId === null) {
    const existingForAccount = getLocalProfileByAccountId(accountId)
    if (existingForAccount && existingForAccount.id !== active.id)
      return await switchToAccount()

    const bound: LocalProfile = {
      ...active,
      name: active.name === DEFAULT_PROFILE_DISPLAY_NAME ? normalizeName(displayName, DEFAULT_PROFILE_DISPLAY_NAME) : active.name,
      boundAccountId: accountId,
      lastUsedAt: now,
    }
    profilesMemory.set(bound.id, bound)
    await persistProfile(bound)
    return { outcome: 'bound', profile: bound }
  }

  return await switchToAccount()
}

/**
 * Deletes every non-active `profile-<id>` database and resets the registry to one fresh unbound profile.
 */
export async function resetAllLocalProfiles(): Promise<LocalProfile> {
  const currentBootId = getBootProfileId()
  // Another window can have added a profile that this window has not read yet. Delete every stored one.
  const knownIds = new Set(profilesMemory.keys())
  if (hydratedFromDeviceDb && isIndexedDbAvailable()) {
    for (const stored of await deviceDatabase().profiles.toArray())
      knownIds.add(stored.id)
  }
  const nonActiveIds = [...knownIds].filter(id => id !== currentBootId)
  await Promise.all(nonActiveIds.map(id => deleteProfileDatabase(id)))

  const now = Date.now()
  const fresh: LocalProfile = {
    id: currentBootId,
    name: DEFAULT_PROFILE_DISPLAY_NAME,
    boundAccountId: null,
    createdAt: now,
    lastUsedAt: now,
  }
  profilesMemory.clear()
  profilesMemory.set(fresh.id, fresh)
  activeProfileIdMemory = fresh.id
  bootProfileId = fresh.id

  if (hydratedFromDeviceDb && isIndexedDbAvailable()) {
    const db = deviceDatabase()
    uncommittedProfileIds.add(fresh.id)
    uncommittedActivePointerWrites += 1
    try {
      await db.transaction('rw', db.profiles, db.device_settings, async () => {
        await db.profiles.clear()
        await db.profiles.put(fresh)
        await db.device_settings.put(activeProfileRecord(fresh.id, now))
      })
    }
    finally {
      uncommittedProfileIds.delete(fresh.id)
      uncommittedActivePointerWrites -= 1
    }
  }
  return fresh
}

/** Resets in-memory profile state for isolated test runs. */
export function resetProfilesMemoryForTesting(initialProfile?: LocalProfile): LocalProfile {
  profileRuntimeEpoch += 1
  profilesMemory.clear()
  externalChangeListeners.clear()
  uncommittedProfileIds.clear()
  uncommittedActivePointerWrites = 0
  hydratedFromDeviceDb = false
  const now = Date.now()
  const profile: LocalProfile = initialProfile ?? {
    id: generateProfileId(),
    name: DEFAULT_PROFILE_DISPLAY_NAME,
    boundAccountId: null,
    createdAt: now,
    lastUsedAt: now,
  }
  profilesMemory.set(profile.id, profile)
  activeProfileIdMemory = profile.id
  bootProfileId = profile.id
  return profile
}
