import type { ManualResetRefReturn } from '@vueuse/core'
import type { Table } from 'dexie'
import type { MaybeRefOrGetter, Ref, WatchOptions } from 'vue'

import type { DeviceSettingRecord, SettingRecord } from './client-db'
import type { LiveTableChange } from './live-table'
import type { SettingsSyncGroup } from './settings-registry'

import { getCurrentScope, onScopeDispose, reactive, ref, toRaw, toValue, watch } from 'vue'

import { writeAntiFoucMirror } from './anti-fouc'
import { deviceDatabase, isIndexedDbAvailable, profileDatabase } from './client-db'
import { compareSerialized, LiveTable } from './live-table'
import {
  defineProfileSettingFamily,
  deviceSettingDefinition,
  findProfileSettingDefinition,
  profileSettingDefinition,
} from './settings-registry'

export interface SettingComposableOptions<T> extends WatchOptions {
  /**
   * When `false`, changes from other windows do not feed back into this ref. A value that the account sync applies in
   * this window still does, and Pinia replication then carries it to the other windows.
   * Use for `pinia-plugin-synced` stores where Pinia replication is the sole cross-window channel.
   * @default true
   */
  listenToChanges?: boolean
  /** Optional custom transform when reading persisted values (for example `Map` hydration or Valibot parsing). */
  deserialize?: (raw: unknown) => T
  /** Optional custom transform before persisting values (for example `Map` serialization). */
  serialize?: (value: T) => unknown
}

/** Where a change came from. `account` is a value that the account sync applied in this window. */
type SettingChangeSource = 'window' | 'account'
type SettingListener = (value: unknown, deleted: boolean, source: SettingChangeSource) => void
type SettingScope = 'profile' | 'device'

function cloneSafe<T>(value: T): T {
  const raw = toRaw(value)
  if (raw === null || raw === undefined || typeof raw !== 'object')
    return raw
  try {
    return structuredClone(raw)
  }
  catch {
    return JSON.parse(JSON.stringify(raw)) as T
  }
}

/**
 * Breaks a tie between two versions of a setting with the same `updatedAt`: by the value, then by the revision.
 * A value wins over a deletion, so two windows that delete and write in the same millisecond agree.
 */
function compareProfileSettingTie(a: SettingRecord, b: SettingRecord): number {
  return compareSerialized([a.deletedAt, a.value], [b.deletedAt, b.value]) || (a.revision - b.revision)
}

/**
 * The settings of one window: `device.device_settings` and `profile-<id>.settings`, read synchronously from memory.
 *
 * Each window runs one runtime, `settingsRuntime`. Writes change memory at once and reach IndexedDB at the end of the
 * task. Every window converges to the newest version of each key, see {@link LiveTable}. A second instance stands
 * for a second window in tests.
 */
export class SettingsRuntime {
  private profileId: string | null
  private profileTable: Table<SettingRecord, string> | null = null
  private readonly profileSubscribers = new Map<string, Set<SettingListener>>()
  /** `true` while `applyRemote` commits, so the subscribers get the source `account`. */
  private applyingAccount = false
  /** Listeners of every profile setting change, local or from another window. */
  private readonly profileChangeListeners = new Set<(keys: string[]) => void>()
  private readonly deviceSubscribers = new Map<string, Set<SettingListener>>()

  private readonly profile = new LiveTable<SettingRecord>({
    keyOf: record => record.key,
    compareTie: compareProfileSettingTie,
    onChange: changes => this.applyProfileChanges(changes),
  })

  private readonly device = new LiveTable<DeviceSettingRecord>({
    keyOf: record => record.key,
    compareTie: (a, b) => compareSerialized(a.value, b.value),
    onChange: (changes) => {
      for (const { key, row } of changes)
        this.notify(this.deviceSubscribers, key, row?.value, !row)
    },
  })

  constructor(profileId: string | null = null) {
    this.profileId = profileId
  }

  get activeProfileId(): string | null {
    return this.profileId
  }

  /** Reads `device.device_settings` and `profile-<profileId>.settings` into memory, and follows their changes. */
  async hydrate(profileId: string): Promise<void> {
    this.profileId = profileId
    this.profile.detach({ notify: true })
    this.device.detach({ notify: true })
    this.profileTable = isIndexedDbAvailable() ? profileDatabase(profileId).settings : null
    await Promise.all([
      this.profile.hydrate(this.profileTable),
      this.device.hydrate(isIndexedDbAvailable() ? deviceDatabase().device_settings : null),
    ])
  }

  /** Empties memory and drops the subscribers. Writes stay in memory until the next `hydrate`. Tests call this. */
  reset(profileId: string | null = this.profileId): void {
    this.profileId = profileId
    this.profileTable = null
    this.profile.detach()
    this.device.detach()
    this.profileSubscribers.clear()
    this.deviceSubscribers.clear()
    this.profileChangeListeners.clear()
  }

  /** Waits until every queued write of this runtime has committed. */
  async flush(): Promise<void> {
    await Promise.all([this.profile.flush(), this.device.flush()])
  }

  /** Waits until the writes have committed and the changes of other windows that were reported are read. */
  async settled(): Promise<void> {
    await Promise.all([this.profile.settled(), this.device.settled()])
  }

  subscribe(scope: SettingScope, key: string, listener: SettingListener): () => void {
    const registry = scope === 'profile' ? this.profileSubscribers : this.deviceSubscribers
    let listeners = registry.get(key)
    if (!listeners) {
      listeners = new Set()
      registry.set(key, listeners)
    }
    listeners.add(listener)
    return () => {
      listeners.delete(listener)
      if (listeners.size === 0 && registry.get(key) === listeners)
        registry.delete(key)
    }
  }

  getProfileRecord<T = unknown>(key: string): SettingRecord<T> | undefined {
    const record = this.profile.get(key)
    if (!record || record.deletedAt !== null)
      return undefined
    return record as SettingRecord<T>
  }

  getProfileValue<T = unknown>(key: string): T | undefined {
    const record = this.getProfileRecord<T>(key)
    return record ? cloneSafe(record.value) : undefined
  }

  setProfileValue<T>(key: string, value: T, options?: { sync?: boolean }): SettingRecord<T> {
    const definition = profileSettingDefinition(key)
    const existing = this.profile.get(key)
    const record: SettingRecord<T> = {
      key,
      namespace: definition.feature,
      value: cloneSafe(value),
      revision: existing?.revision ?? 0,
      dirty: options?.sync === false ? (existing?.dirty ?? 0) : 1,
      syncGroup: definition.syncGroup,
      secret: definition.secret,
      ...(definition.mirror ? { mirror: definition.mirror } : {}),
      updatedAt: this.profile.stamp(),
      deletedAt: null,
    }
    this.profile.commit({ put: [record] })
    return record
  }

  softDeleteProfile(key: string): void {
    const existing = this.profile.get(key)
    const definition = profileSettingDefinition(key)
    const now = this.profile.stamp()
    this.profile.commit({
      put: [{
        key,
        namespace: definition.feature,
        value: null,
        revision: existing?.revision ?? 0,
        dirty: 1,
        syncGroup: definition.syncGroup,
        secret: definition.secret,
        ...(definition.mirror ? { mirror: definition.mirror } : {}),
        updatedAt: now,
        deletedAt: now,
      }],
    })
  }

  removeProfilePrefix(prefix: string): void {
    for (const key of [...this.profile.keys()].filter(key => key.startsWith(prefix)))
      this.softDeleteProfile(key)
  }

  /** The live settings of this profile, read from memory. The account sync reads them in one task with its write. */
  listProfileRecords(): SettingRecord[] {
    return [...this.profile.values()].filter(row => row.deletedAt === null)
  }

  /** Calls `listener` with the keys of each committed or received change of a profile setting. Returns the stop function. */
  onProfileChange(listener: (keys: string[]) => void): () => void {
    this.profileChangeListeners.add(listener)
    return () => {
      this.profileChangeListeners.delete(listener)
    }
  }

  /** Lists the live settings of one feature. Reads the `namespace` index when the runtime is bound to IndexedDB. */
  async listProfileByNamespace(namespace: string): Promise<SettingRecord[]> {
    const table = this.profileTable
    if (table) {
      await this.profile.flush()
      const rows = await table.where('namespace').equals(namespace).toArray()
      return rows.filter(row => row.deletedAt === null)
    }
    return [...this.profile.values()].filter(row => row.namespace === namespace && row.deletedAt === null)
  }

  /** Lists the settings that wait for a cloud upload. Reads the `dirty` index when the runtime is bound to IndexedDB. */
  async listDirtyProfile(syncGroup?: SettingsSyncGroup): Promise<SettingRecord[]> {
    const table = this.profileTable
    let rows: SettingRecord[]
    if (table) {
      await this.profile.flush()
      rows = await table.where('dirty').equals(1).toArray()
    }
    else {
      rows = [...this.profile.values()].filter(row => row.dirty === 1)
    }
    return syncGroup ? rows.filter(row => row.syncGroup === syncGroup) : rows
  }

  /** Marks an uploaded setting clean with its server revision, unless a newer local write replaced it meanwhile. */
  ackSynced(key: string, revision: number, expectedUpdatedAt: number): void {
    const current = this.profile.get(key)
    if (!current || current.updatedAt !== expectedUpdatedAt)
      return
    this.profile.commit({ put: [{ ...current, revision, dirty: 0 }] })
  }

  /**
   * Applies a setting that the cloud acknowledged, including a deletion, without marking it dirty.
   *
   * The cloud version becomes the newest local version, so every window takes it. A local change that is not
   * uploaded yet and is newer than the cloud version stays instead: its upload lets the server decide.
   */
  applyRemote(record: SettingRecord): void {
    const current = this.profile.get(record.key)
    if (current && current.dirty === 1 && current.updatedAt > record.updatedAt)
      return
    // The first-frame mirror is a choice of this client, so the cloud does not carry it. The declaration gives it.
    const mirror = findProfileSettingDefinition(record.key)?.mirror
    // The commit notifies the subscribers in this task, so they can tell the account value from a change of a window.
    this.applyingAccount = true
    try {
      this.profile.commit({
        put: [{
          ...cloneSafe(record),
          ...(mirror ? { mirror } : {}),
          dirty: 0,
          updatedAt: Math.max(record.updatedAt, this.profile.stamp()),
        }],
      })
    }
    finally {
      this.applyingAccount = false
    }
  }

  getDeviceRecord<T = unknown>(key: string): DeviceSettingRecord<T> | undefined {
    return this.device.get(key) as DeviceSettingRecord<T> | undefined
  }

  getDeviceValue<T = unknown>(key: string): T | undefined {
    const record = this.device.get(key)
    return record ? cloneSafe(record.value as T) : undefined
  }

  setDeviceValue<T>(key: string, value: T): DeviceSettingRecord<T> {
    const definition = deviceSettingDefinition(key)
    const record: DeviceSettingRecord<T> = {
      key,
      namespace: definition.feature,
      value: cloneSafe(value),
      updatedAt: this.device.stamp(),
    }
    this.device.commit({ put: [record] })
    return record
  }

  deleteDevice(key: string): void {
    this.device.commit({ remove: [key] })
  }

  async clearProfile(): Promise<void> {
    await this.profile.clear()
  }

  private notify(registry: Map<string, Set<SettingListener>>, key: string, value: unknown, deleted: boolean, source: SettingChangeSource = 'window'): void {
    const listeners = registry.get(key)
    if (!listeners)
      return
    for (const listener of [...listeners])
      listener(value, deleted, source)
  }

  private applyProfileChanges(changes: LiveTableChange<SettingRecord>[]): void {
    for (const { key, row } of changes) {
      const deleted = !row || row.deletedAt !== null
      const mirror = findProfileSettingDefinition(key)?.mirror ?? row?.mirror
      if (mirror)
        writeAntiFoucMirror(mirror, deleted ? null : row.value)
      this.notify(this.profileSubscribers, key, deleted ? undefined : row.value, deleted, this.applyingAccount ? 'account' : 'window')
    }
    if (changes.length === 0)
      return
    const keys = changes.map(change => change.key)
    for (const listener of [...this.profileChangeListeners])
      listener(keys)
  }
}

/** The settings runtime of this window. */
export const settingsRuntime = new SettingsRuntime()

/** Awaits every queued IndexedDB setting write. Useful in migrations and tests. */
export async function flushClientStorageWrites(): Promise<void> {
  await settingsRuntime.flush()
}

export function getActiveSettingsProfileId(): string | null {
  return settingsRuntime.activeProfileId
}

/** Hydrates both `device.device_settings` and `profile-<profileId>.settings` into memory for synchronous reads. */
export async function hydrateSettingsRuntime(profileId: string): Promise<void> {
  await settingsRuntime.hydrate(profileId)
}

/** Clears the in-memory settings caches and subscribers. Tests call this between isolated cases. */
export function resetSettingsRuntimeCache(profileId: string | null = settingsRuntime.activeProfileId): void {
  settingsRuntime.reset(profileId)
}

export function getProfileSettingRecord<T = unknown>(key: string): SettingRecord<T> | undefined {
  return settingsRuntime.getProfileRecord<T>(key)
}

export function getProfileSettingValue<T = unknown>(key: string): T | undefined {
  return settingsRuntime.getProfileValue<T>(key)
}

export function setProfileSettingValue<T>(key: string, value: T, options?: { sync?: boolean }): SettingRecord<T> {
  return settingsRuntime.setProfileValue(key, value, options)
}

export function softDeleteProfileSetting(key: string): void {
  settingsRuntime.softDeleteProfile(key)
}

export function removeProfileSettingPrefix(prefix: string): void {
  settingsRuntime.removeProfilePrefix(prefix)
}

/** Lists the live settings of one feature using the IndexedDB `namespace` index when available. */
export async function listProfileSettingsByNamespace(namespace: string): Promise<SettingRecord[]> {
  return await settingsRuntime.listProfileByNamespace(namespace)
}

/** Lists dirty settings awaiting cloud push using the IndexedDB `dirty` index when available. */
export async function listDirtyProfileSettings(syncGroup?: SettingsSyncGroup): Promise<SettingRecord[]> {
  return await settingsRuntime.listDirtyProfile(syncGroup)
}

/** Marks a pushed setting clean with its server-issued revision if no newer local write occurred. */
export function ackSyncedProfileSetting(key: string, revision: number, expectedUpdatedAt: number): void {
  settingsRuntime.ackSynced(key, revision, expectedUpdatedAt)
}

/** Applies a cloud-acknowledged setting record (including soft deletions) locally without re-marking dirty. */
export function applyRemoteProfileSetting(record: SettingRecord): void {
  settingsRuntime.applyRemote(record)
}

export function getDeviceSettingRecord<T = unknown>(key: string): DeviceSettingRecord<T> | undefined {
  return settingsRuntime.getDeviceRecord<T>(key)
}

export function getDeviceSettingValue<T = unknown>(key: string): T | undefined {
  return settingsRuntime.getDeviceValue<T>(key)
}

export function setDeviceSettingValue<T>(key: string, value: T): DeviceSettingRecord<T> {
  return settingsRuntime.setDeviceValue(key, value)
}

export function deleteDeviceSetting(key: string): void {
  settingsRuntime.deleteDevice(key)
}

export async function clearActiveProfileSettings(): Promise<void> {
  await settingsRuntime.clearProfile()
}

function createSettingRef<T>(
  scope: 'profile' | 'device',
  key: MaybeRefOrGetter<string>,
  initialValue: MaybeRefOrGetter<T>,
  options?: SettingComposableOptions<T>,
): ManualResetRefReturn<T> {
  const copyInitialValue = (): T => typeof initialValue === 'function'
    ? (initialValue as () => T)()
    : cloneSafe(toValue(initialValue))

  // A ref writes on its first change, so an undeclared key fails here, where the caller can see it.
  const declared = (resolvedKey: string) => scope === 'profile' ? profileSettingDefinition(resolvedKey) : deviceSettingDefinition(resolvedKey)

  const readForKey = (resolvedKey: string): T => {
    declared(resolvedKey)
    const raw = scope === 'profile'
      ? getProfileSettingValue(resolvedKey)
      : getDeviceSettingValue(resolvedKey)
    if (raw === undefined)
      return copyInitialValue()
    if (options?.deserialize) {
      try {
        return options.deserialize(raw)
      }
      catch {
        return copyInitialValue()
      }
    }
    const sample = copyInitialValue()
    if (typeof sample === 'string' && (typeof raw === 'number' || typeof raw === 'boolean'))
      return String(raw) as T
    if (typeof sample === 'number' && typeof raw === 'string' && raw.trim() !== '' && Number.isFinite(Number(raw)))
      return Number(raw) as T
    if (typeof sample === 'boolean' && typeof raw === 'string')
      return (raw === 'true') as T
    return raw as T
  }

  const writeForKey = (resolvedKey: string, value: T) => {
    const payload = options?.serialize ? options.serialize(value) : value
    if (scope === 'profile')
      setProfileSettingValue(resolvedKey, payload)
    else
      setDeviceSettingValue(resolvedKey, payload)
  }

  let currentKey = toValue(key)
  const state = Object.assign(ref<T>(readForKey(currentKey)) as Ref<T>, { reset: () => {} }) as ManualResetRefReturn<T>

  let writingSelf = false
  let applyingExternal = false

  state.reset = () => {
    const fresh = copyInitialValue()
    applyingExternal = true
    try {
      state.value = fresh
    }
    finally {
      applyingExternal = false
    }
    writingSelf = true
    try {
      writeForKey(currentKey, fresh)
    }
    finally {
      writingSelf = false
    }
  }

  watch(state, (nextValue) => {
    if (applyingExternal)
      return
    writingSelf = true
    try {
      writeForKey(currentKey, nextValue)
    }
    finally {
      writingSelf = false
    }
  }, { deep: true, flush: 'sync', ...options })

  let unsubscribeCurrent: (() => void) | undefined

  const subscribeKey = (targetKey: string) => {
    unsubscribeCurrent?.()
    unsubscribeCurrent = undefined
    const listener = (incoming: unknown, deleted: boolean, source: SettingChangeSource) => {
      if (writingSelf || (options?.listenToChanges === false && source !== 'account'))
        return
      const nextValue = deleted
        ? copyInitialValue()
        : options?.deserialize
          ? options.deserialize(incoming)
          : cloneSafe(incoming as T)
      if (toRaw(nextValue) === toRaw(state.value))
        return
      applyingExternal = true
      try {
        state.value = nextValue
      }
      finally {
        applyingExternal = false
      }
    }
    unsubscribeCurrent = settingsRuntime.subscribe(scope, targetKey, listener)
  }

  subscribeKey(currentKey)

  if (typeof key === 'function' || (typeof key === 'object' && key !== null && 'value' in key)) {
    watch(() => toValue(key), (nextKey) => {
      if (nextKey === currentKey)
        return
      currentKey = nextKey
      subscribeKey(nextKey)
      applyingExternal = true
      try {
        state.value = readForKey(nextKey)
      }
      finally {
        applyingExternal = false
      }
    }, { flush: 'sync' })
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      unsubscribeCurrent?.()
    })
  }

  return state
}

/** Reactive profile-scoped setting backed by `profile-<id>.settings` (IndexedDB + in-memory cache). */
export function useProfileSetting<T>(
  key: MaybeRefOrGetter<string>,
  initialValue: MaybeRefOrGetter<T>,
  options?: SettingComposableOptions<T>,
): ManualResetRefReturn<T> {
  return createSettingRef('profile', key, initialValue, options)
}

/** Reactive device-only setting backed by `device.device_settings` (IndexedDB + in-memory cache). */
export function useDeviceSetting<T>(
  key: MaybeRefOrGetter<string>,
  initialValue: MaybeRefOrGetter<T>,
  options?: SettingComposableOptions<T>,
): ManualResetRefReturn<T> {
  return createSettingRef('device', key, initialValue, options)
}

// --- Display-model-scoped settings backed by `profile-<id>.settings` ---

/** The settings of one display model, for example `avatar-model.<model id>.live2d.scale`. */
const avatarModelSettingKey = defineProfileSettingFamily('avatar-model', { syncGroup: 'characters' })
/** The value that a display model setting starts from before a model is active, for example `avatar-default.live2d.scale`. */
const avatarDefaultSettingKey = defineProfileSettingFamily('avatar-default', { syncGroup: 'characters' })

export type DisplayModelSettingsScope = 'live2d' | 'three' | 'mmd' | 'spine' | 'tachie' | 'catchlight'

interface ModelScopedSettingRegistration {
  scope: DisplayModelSettingsScope
  unscopedKey: string
  copyDefault: () => unknown
}

const activeModelIds = reactive<Record<DisplayModelSettingsScope, string>>({
  live2d: '',
  three: '',
  mmd: '',
  spine: '',
  tachie: '',
  catchlight: '',
})
const modelRegistrations: ModelScopedSettingRegistration[] = []

/**
 * Returns the stored key of one display model setting. `name` is the setting inside the renderer, for example `live2d.scale`.
 *
 * @example
 * modelScopedSettingKey('model-1', 'live2d.scale')
 * // => 'avatar-model.model-1.live2d.scale'
 */
export function modelScopedSettingKey(modelId: string, name: string): string {
  return avatarModelSettingKey(`${modelId}.${name}`)
}

function unscopedModelSettingKey(name: string): string {
  return avatarDefaultSettingKey(name)
}

function resolveModelSettingKey(scope: DisplayModelSettingsScope, unscopedKey: string): string {
  const modelId = activeModelIds[scope]
  return modelId ? modelScopedSettingKey(modelId, unscopedKey) : unscopedModelSettingKey(unscopedKey)
}

function seedModelScopedSetting(registration: ModelScopedSettingRegistration, modelId: string): void {
  if (!modelId)
    return
  const scopedKey = modelScopedSettingKey(modelId, registration.unscopedKey)
  if (getProfileSettingRecord(scopedKey))
    return

  const unscopedKey = unscopedModelSettingKey(registration.unscopedKey)
  const existingUnscoped = getProfileSettingValue(unscopedKey)
  if (existingUnscoped !== undefined) {
    setProfileSettingValue(scopedKey, existingUnscoped)
    softDeleteProfileSetting(unscopedKey)
    return
  }

  setProfileSettingValue(scopedKey, registration.copyDefault())
}

export function setActiveDisplayModelForSettings(scope: DisplayModelSettingsScope, modelId: string): void {
  if (activeModelIds[scope] === modelId)
    return
  for (const registration of modelRegistrations) {
    if (registration.scope === scope)
      seedModelScopedSetting(registration, modelId)
  }
  activeModelIds[scope] = modelId
}

export function activeDisplayModelForSettings(scope: DisplayModelSettingsScope): string {
  return activeModelIds[scope]
}

export function removeDisplayModelSettings(modelId: string): void {
  if (!modelId)
    return
  removeProfileSettingPrefix(modelScopedSettingKey(modelId, ''))
}

export function useModelScopedSetting<T>(
  scope: DisplayModelSettingsScope,
  unscopedKey: string,
  initialValue: MaybeRefOrGetter<T>,
  options?: SettingComposableOptions<T>,
): ManualResetRefReturn<T> {
  const copyDefault = () => typeof initialValue === 'function'
    ? (initialValue as () => T)()
    : cloneSafe(toValue(initialValue))
  const registration: ModelScopedSettingRegistration = { scope, unscopedKey, copyDefault }
  modelRegistrations.push(registration)
  seedModelScopedSetting(registration, activeModelIds[scope])
  return useProfileSetting<T>(() => resolveModelSettingKey(scope, unscopedKey), initialValue, options)
}

export function resetModelScopedSettingsForTesting(): void {
  modelRegistrations.length = 0
  for (const scope of Object.keys(activeModelIds) as DisplayModelSettingsScope[])
    activeModelIds[scope] = ''
}

/** Seeds a profile setting synchronously (and writes through to IndexedDB). Useful for tests. */
export function seedProfileSetting<T>(key: string, value: T): SettingRecord<T> {
  return setProfileSettingValue(key, value)
}

/** Seeds a device setting synchronously (and writes through to IndexedDB). Useful for tests. */
export function seedDeviceSetting<T>(key: string, value: T): DeviceSettingRecord<T> {
  return setDeviceSettingValue(key, value)
}
