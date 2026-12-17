import {
  deleteProfileDatabase,
  DEVICE_STORES,
  generateProfileId,
  idbClear,
  idbDelete,
  idbGet,
  idbGetAll,
  idbPut,
  idbRequest,
  idbTransactionDone,
  isIndexedDbAvailable,
  openDeviceDatabase,
} from './client-db'

export const DEFAULT_PROFILE_DISPLAY_NAME = 'Default'
export const ACTIVE_PROFILE_SETTING_KEY = 'meta/active-profile-id'

const PROFILES_BROADCAST_CHANNEL = 'airi:client-storage:profiles'

/**
 * One client-local profile stored in `device.profiles`.
 * All profiles (including the initial profile) use a 12-character lowercase alphanumeric ID.
 * The cloud server knows only accounts (`boundAccountId`).
 */
export interface LocalProfile {
  id: string
  name: string
  boundAccountId: string | null
  createdAt: number
  lastUsedAt: number
}

export type ProfileReconcileResult
  = | { outcome: 'matched', profile: LocalProfile }
    | { outcome: 'bound', profile: LocalProfile }
    | { outcome: 'switched', profile: LocalProfile, created: boolean }

export type ProfileReloadHandler = () => void | Promise<void>

type ProfileBroadcastMessage
  = | { kind: 'active-changed', activeProfileId: string }
    | { kind: 'profiles-updated' }

const profilesMemory = new Map<string, LocalProfile>()
let activeProfileIdMemory: string | null = null
let bootProfileId: string | null = null
let hydratedFromDeviceDb = false
let profileRuntimeEpoch = 0
let reloadHandler: ProfileReloadHandler | null = null
let profilesChannel: BroadcastChannel | null = null
const externalChangeListeners = new Set<() => void>()

function normalizeName(name: string | undefined, fallback: string): string {
  const trimmed = name?.trim()
  return trimmed && trimmed.length > 0 ? trimmed : fallback
}

function closeProfilesChannel(): void {
  if (profilesChannel) {
    try {
      profilesChannel.close()
    }
    catch {}
    profilesChannel = null
  }
}

function ensureProfilesChannel(): BroadcastChannel | null {
  if (!hydratedFromDeviceDb || typeof BroadcastChannel === 'undefined')
    return null
  if (!profilesChannel) {
    profilesChannel = new BroadcastChannel(PROFILES_BROADCAST_CHANNEL)
    profilesChannel.onmessage = (event: MessageEvent<ProfileBroadcastMessage>) => {
      const msg = event.data
      if (!msg)
        return
      if (msg.kind === 'active-changed')
        activeProfileIdMemory = msg.activeProfileId
      for (const listener of externalChangeListeners)
        listener()
    }
  }
  return profilesChannel
}

function broadcastProfiles(message: ProfileBroadcastMessage): void {
  try {
    ensureProfilesChannel()?.postMessage(message)
  }
  catch {}
}

export function onProfilesExternalChange(listener: () => void): () => void {
  ensureProfilesChannel()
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
async function readRegistryWithInitialProfile(db: IDBDatabase): Promise<{ rows: LocalProfile[], activeProfileId: string | null }> {
  const tx = db.transaction([DEVICE_STORES.profiles, DEVICE_STORES.deviceSettings], 'readwrite')
  const done = idbTransactionDone(tx)
  const profilesStore = tx.objectStore(DEVICE_STORES.profiles)
  const settingsStore = tx.objectStore(DEVICE_STORES.deviceSettings)

  const rows = await idbRequest(profilesStore.getAll() as IDBRequest<LocalProfile[]>)
  const activeSetting = await idbRequest(settingsStore.get(ACTIVE_PROFILE_SETTING_KEY) as IDBRequest<{ key: string, value: string } | undefined>)
  let activeProfileId = typeof activeSetting?.value === 'string' && activeSetting.value.length > 0 ? activeSetting.value : null

  if (rows.length === 0) {
    const now = Date.now()
    const initial: LocalProfile = {
      id: generateProfileId(),
      name: DEFAULT_PROFILE_DISPLAY_NAME,
      boundAccountId: null,
      createdAt: now,
      lastUsedAt: now,
    }
    profilesStore.put(initial)
    settingsStore.put({
      key: ACTIVE_PROFILE_SETTING_KEY,
      namespace: 'meta',
      value: initial.id,
      updatedAt: now,
    })
    rows.push(initial)
    activeProfileId = initial.id
  }

  await done
  return { rows, activeProfileId }
}

/** Loads all profiles and the active pointer from `device` IndexedDB, creating an initial profile when empty. */
export async function hydrateProfilesFromDevice(): Promise<LocalProfile> {
  ensureProfilesChannel()
  if (!isIndexedDbAvailable())
    return ensureInMemoryProfile()

  hydratedFromDeviceDb = true
  const db = await openDeviceDatabase()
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
  if (storedActiveId !== active.id) {
    await idbPut(db, DEVICE_STORES.deviceSettings, {
      key: ACTIVE_PROFILE_SETTING_KEY,
      namespace: 'meta',
      value: active.id,
      updatedAt: Date.now(),
    })
  }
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
  const db = await openDeviceDatabase()
  await idbPut(db, DEVICE_STORES.profiles, profile)
}

async function persistActiveProfileId(profileId: string): Promise<void> {
  if (!hydratedFromDeviceDb || !isIndexedDbAvailable())
    return
  const db = await openDeviceDatabase()
  await idbPut(db, DEVICE_STORES.deviceSettings, {
    key: ACTIVE_PROFILE_SETTING_KEY,
    namespace: 'meta',
    value: profileId,
    updatedAt: Date.now(),
  })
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
  broadcastProfiles({ kind: 'profiles-updated' })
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
  broadcastProfiles({ kind: 'profiles-updated' })
  return updated
}

export async function setActiveLocalProfile(profileId: string): Promise<LocalProfile | undefined> {
  const target = profilesMemory.get(profileId)
  if (!target)
    return undefined

  const updated: LocalProfile = { ...target, lastUsedAt: Date.now() }
  profilesMemory.set(profileId, updated)
  activeProfileIdMemory = profileId
  await persistProfile(updated)
  await persistActiveProfileId(profileId)
  broadcastProfiles({ kind: 'active-changed', activeProfileId: profileId })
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

  if (hydratedFromDeviceDb && isIndexedDbAvailable()) {
    const db = await openDeviceDatabase()
    await idbDelete(db, DEVICE_STORES.profiles, profileId)
  }
  await deleteProfileDatabase(profileId)
  broadcastProfiles({ kind: 'profiles-updated' })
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
    const db = await openDeviceDatabase()
    const rows = await idbGetAll<LocalProfile>(db, DEVICE_STORES.profiles)
    const activeRow = await idbGet<{ key: string, value: string }>(db, DEVICE_STORES.deviceSettings, ACTIVE_PROFILE_SETTING_KEY)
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
    broadcastProfiles({ kind: 'profiles-updated' })
    return { outcome: 'bound', profile: bound }
  }

  return await switchToAccount()
}

/**
 * Deletes every non-active `profile-<id>` database and resets the registry to one fresh unbound profile.
 */
export async function resetAllLocalProfiles(): Promise<LocalProfile> {
  const currentBootId = getBootProfileId()
  const nonActiveIds = [...profilesMemory.keys()].filter(id => id !== currentBootId)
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
    const db = await openDeviceDatabase()
    await idbClear(db, DEVICE_STORES.profiles)
    await idbPut(db, DEVICE_STORES.profiles, fresh)
    await persistActiveProfileId(fresh.id)
  }
  broadcastProfiles({ kind: 'profiles-updated' })
  return fresh
}

/** Resets in-memory profile state for isolated test runs. */
export function resetProfilesMemoryForTesting(initialProfile?: LocalProfile): LocalProfile {
  profileRuntimeEpoch += 1
  profilesMemory.clear()
  externalChangeListeners.clear()
  hydratedFromDeviceDb = false
  closeProfilesChannel()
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
