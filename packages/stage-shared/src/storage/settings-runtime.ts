import type { ManualResetRefReturn } from '@vueuse/core'
import type { MaybeRefOrGetter, Ref, WatchOptions } from 'vue'

import type { AntiFoucMirrorKey } from './anti-fouc'
import type { SettingsSyncGroup } from './settings-registry'

import { getCurrentScope, onScopeDispose, reactive, ref, toRaw, toValue, watch } from 'vue'

import { writeAntiFoucMirror } from './anti-fouc'
import {
  DEVICE_STORES,
  idbClear,
  idbDelete,
  idbGetAll,
  idbGetAllByIndex,
  idbPut,
  isIndexedDbAvailable,
  openDeviceDatabase,
  openProfileDatabase,
  PROFILE_STORES,
} from './client-db'
import {
  defineProfileSettingFamily,
  deviceSettingDefinition,
  findProfileSettingDefinition,
  profileSettingDefinition,
} from './settings-registry'

/**
 * Isomorphic setting record stored in `profile-<id>.settings` and mirrored 1:1 on the cloud
 * (where the server adds `user_id` ACL enforcement and issues monotonic `revision` values).
 */
export interface SettingRecord<T = unknown> {
  key: string
  /** The feature that declared the setting. Indexed, so a feature can list its settings. */
  namespace: string
  value: T
  /** Server-issued monotonic revision. `0` until acknowledged by cloud sync. */
  revision: number
  /** `1` when changed locally and awaiting push; `0` when clean. Indexed for O(dirty) queries. */
  dirty: 0 | 1
  syncGroup: SettingsSyncGroup
  secret: boolean
  /** The `localStorage` key that mirrors the value for the first frame, when the setting has one. */
  mirror?: AntiFoucMirrorKey
  updatedAt: number
  deletedAt: number | null
}

/** Device-only setting record stored in `device.device_settings`. Never leaves the device. */
export interface DeviceSettingRecord<T = unknown> {
  key: string
  /** The feature that declared the setting. */
  namespace: string
  value: T
  updatedAt: number
}

export interface SettingComposableOptions<T> extends WatchOptions {
  /**
   * When `false`, remote `BroadcastChannel` updates do not feed back into this ref.
   * Use for `pinia-plugin-synced` stores where Pinia replication is the sole cross-window channel.
   * @default true
   */
  listenToChanges?: boolean
  /** Optional custom transform when reading persisted values (for example `Map` hydration or Valibot parsing). */
  deserialize?: (raw: unknown) => T
  /** Optional custom transform before persisting values (for example `Map` serialization). */
  serialize?: (value: T) => unknown
}

const BROADCAST_CHANNEL_NAME = 'airi:client-storage:settings'

type SettingsBroadcastMessage
  = | { kind: 'profile-put', profileId: string, record: SettingRecord }
    | { kind: 'profile-delete', profileId: string, key: string }
    | { kind: 'device-put', record: DeviceSettingRecord }
    | { kind: 'device-delete', key: string }

const profileCache = new Map<string, SettingRecord>()
const deviceCache = new Map<string, DeviceSettingRecord>()
const profileSubscribers = new Map<string, Set<(value: unknown, deleted: boolean) => void>>()
const deviceSubscribers = new Map<string, Set<(value: unknown, deleted: boolean) => void>>()

let activeRuntimeProfileId: string | null = null
let pendingWriteChain: Promise<void> = Promise.resolve()
let broadcastChannel: BroadcastChannel | null = null
let broadcastEnabled = false

function closeBroadcastChannel(): void {
  if (broadcastChannel) {
    try {
      broadcastChannel.close()
    }
    catch {}
    broadcastChannel = null
  }
}

function ensureBroadcastChannel(): BroadcastChannel | null {
  if (!broadcastEnabled || typeof BroadcastChannel === 'undefined')
    return null
  if (!broadcastChannel) {
    broadcastChannel = new BroadcastChannel(BROADCAST_CHANNEL_NAME)
    broadcastChannel.onmessage = (event: MessageEvent<SettingsBroadcastMessage>) => {
      const message = event.data
      if (!message || typeof message !== 'object')
        return
      if (message.kind === 'profile-put') {
        if (message.profileId !== activeRuntimeProfileId)
          return
        profileCache.set(message.record.key, message.record)
        notifySubscribers(profileSubscribers, message.record.key, message.record.value, message.record.deletedAt !== null)
      }
      else if (message.kind === 'profile-delete') {
        if (message.profileId !== activeRuntimeProfileId)
          return
        profileCache.delete(message.key)
        notifySubscribers(profileSubscribers, message.key, undefined, true)
      }
      else if (message.kind === 'device-put') {
        deviceCache.set(message.record.key, message.record)
        notifySubscribers(deviceSubscribers, message.record.key, message.record.value, false)
      }
      else if (message.kind === 'device-delete') {
        deviceCache.delete(message.key)
        notifySubscribers(deviceSubscribers, message.key, undefined, true)
      }
    }
  }
  return broadcastChannel
}

function postBroadcast(message: SettingsBroadcastMessage): void {
  try {
    ensureBroadcastChannel()?.postMessage(message)
  }
  catch {}
}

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

function notifySubscribers(
  registry: Map<string, Set<(value: unknown, deleted: boolean) => void>>,
  key: string,
  value: unknown,
  deleted: boolean,
): void {
  const listeners = registry.get(key)
  if (!listeners)
    return
  for (const listener of listeners)
    listener(value, deleted)
}

function enqueueIdbWrite(task: () => Promise<void>): void {
  pendingWriteChain = pendingWriteChain
    .catch(() => {})
    .then(async () => {
      if (!isIndexedDbAvailable())
        return
      await task()
    })
    .catch((error) => {
      console.warn('[client-storage] IndexedDB write failed:', error)
    })
}

/** Awaits every queued IndexedDB setting write. Useful in migrations and tests. */
export async function flushClientStorageWrites(): Promise<void> {
  await pendingWriteChain
}

export function getActiveSettingsProfileId(): string | null {
  return activeRuntimeProfileId
}

/** Hydrates both `device.device_settings` and `profile-<profileId>.settings` into memory for synchronous reads. */
export async function hydrateSettingsRuntime(profileId: string): Promise<void> {
  activeRuntimeProfileId = profileId
  broadcastEnabled = true
  profileCache.clear()
  deviceCache.clear()
  ensureBroadcastChannel()

  if (!isIndexedDbAvailable())
    return

  const [deviceDb, profileDb] = await Promise.all([
    openDeviceDatabase(),
    openProfileDatabase(profileId),
  ])

  const [deviceRows, profileRows] = await Promise.all([
    idbGetAll<DeviceSettingRecord>(deviceDb, DEVICE_STORES.deviceSettings),
    idbGetAll<SettingRecord>(profileDb, PROFILE_STORES.settings),
  ])

  for (const row of deviceRows)
    deviceCache.set(row.key, row)
  for (const row of profileRows) {
    profileCache.set(row.key, row)
    if (row.deletedAt === null && row.mirror)
      writeAntiFoucMirror(row.mirror, row.value)
  }

  for (const key of deviceSubscribers.keys()) {
    const row = deviceCache.get(key)
    notifySubscribers(deviceSubscribers, key, row?.value, !row)
  }
  for (const key of profileSubscribers.keys()) {
    const row = profileCache.get(key)
    const deleted = !row || row.deletedAt !== null
    notifySubscribers(profileSubscribers, key, deleted ? undefined : row.value, deleted)
  }
}

/** Clears the in-memory settings caches and subscribers. Tests call this between isolated cases. */
export function resetSettingsRuntimeCache(profileId: string | null = activeRuntimeProfileId): void {
  activeRuntimeProfileId = profileId
  broadcastEnabled = false
  closeBroadcastChannel()
  profileCache.clear()
  deviceCache.clear()
  profileSubscribers.clear()
  deviceSubscribers.clear()
}

export function getProfileSettingRecord<T = unknown>(key: string): SettingRecord<T> | undefined {
  const record = profileCache.get(key)
  if (!record || record.deletedAt !== null)
    return undefined
  return record as SettingRecord<T>
}

export function getProfileSettingValue<T = unknown>(key: string): T | undefined {
  const record = getProfileSettingRecord<T>(key)
  return record ? cloneSafe(record.value) : undefined
}

export function setProfileSettingValue<T>(key: string, value: T, options?: { sync?: boolean }): SettingRecord<T> {
  const definition = profileSettingDefinition(key)
  const existing = profileCache.get(key)
  const record: SettingRecord<T> = {
    key,
    namespace: definition.feature,
    value: cloneSafe(value),
    revision: existing?.revision ?? 0,
    dirty: options?.sync === false ? (existing?.dirty ?? 0) : 1,
    syncGroup: definition.syncGroup,
    secret: definition.secret,
    ...(definition.mirror ? { mirror: definition.mirror } : {}),
    updatedAt: Date.now(),
    deletedAt: null,
  }
  profileCache.set(key, record)
  if (definition.mirror)
    writeAntiFoucMirror(definition.mirror, record.value)

  notifySubscribers(profileSubscribers, key, record.value, false)

  const targetProfileId = activeRuntimeProfileId
  if (targetProfileId) {
    postBroadcast({ kind: 'profile-put', profileId: targetProfileId, record })
    enqueueIdbWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      await idbPut(db, PROFILE_STORES.settings, record)
    })
  }
  return record
}

export function softDeleteProfileSetting(key: string): void {
  const existing = profileCache.get(key)
  const definition = profileSettingDefinition(key)
  const now = Date.now()
  const tombstone: SettingRecord<null> = {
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
  }
  profileCache.set(key, tombstone)
  if (definition.mirror)
    writeAntiFoucMirror(definition.mirror, null)

  notifySubscribers(profileSubscribers, key, undefined, true)

  const targetProfileId = activeRuntimeProfileId
  if (targetProfileId) {
    postBroadcast({ kind: 'profile-delete', profileId: targetProfileId, key })
    enqueueIdbWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      await idbPut(db, PROFILE_STORES.settings, tombstone)
    })
  }
}

export function removeProfileSettingPrefix(prefix: string): void {
  const matchingKeys = [...profileCache.keys()].filter(key => key.startsWith(prefix))
  for (const key of matchingKeys)
    softDeleteProfileSetting(key)
}

/** Lists the live settings of one feature using the IndexedDB `namespace` index when available. */
export async function listProfileSettingsByNamespace(namespace: string): Promise<SettingRecord[]> {
  const targetProfileId = activeRuntimeProfileId
  if (targetProfileId && isIndexedDbAvailable()) {
    await flushClientStorageWrites()
    const db = await openProfileDatabase(targetProfileId)
    const rows = await idbGetAllByIndex<SettingRecord>(db, PROFILE_STORES.settings, 'namespace', namespace)
    return rows.filter(row => row.deletedAt === null)
  }
  return [...profileCache.values()].filter(row => row.namespace === namespace && row.deletedAt === null)
}

/** Lists dirty settings awaiting cloud push using the IndexedDB `dirty` index when available. */
export async function listDirtyProfileSettings(syncGroup?: SettingsSyncGroup): Promise<SettingRecord[]> {
  const targetProfileId = activeRuntimeProfileId
  let rows: SettingRecord[]
  if (targetProfileId && isIndexedDbAvailable()) {
    await flushClientStorageWrites()
    const db = await openProfileDatabase(targetProfileId)
    rows = await idbGetAllByIndex<SettingRecord>(db, PROFILE_STORES.settings, 'dirty', 1)
  }
  else {
    rows = [...profileCache.values()].filter(row => row.dirty === 1)
  }
  return syncGroup ? rows.filter(row => row.syncGroup === syncGroup) : rows
}

/** Marks a pushed setting clean with its server-issued revision if no newer local write occurred. */
export function ackSyncedProfileSetting(key: string, revision: number, expectedUpdatedAt: number): void {
  const current = profileCache.get(key)
  if (!current || current.updatedAt !== expectedUpdatedAt)
    return
  const updated: SettingRecord = { ...current, revision, dirty: 0 }
  profileCache.set(key, updated)
  const targetProfileId = activeRuntimeProfileId
  if (targetProfileId) {
    enqueueIdbWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      await idbPut(db, PROFILE_STORES.settings, updated)
    })
  }
}

/** Applies a cloud-acknowledged setting record (including soft deletions) locally without re-marking dirty. */
export function applyRemoteProfileSetting(record: SettingRecord): void {
  // The first-frame mirror is a choice of this client, so the cloud does not carry it. The declaration gives it.
  const mirror = findProfileSettingDefinition(record.key)?.mirror
  const clean: SettingRecord = { ...cloneSafe(record), ...(mirror ? { mirror } : {}), dirty: 0 }
  profileCache.set(clean.key, clean)
  if (clean.mirror)
    writeAntiFoucMirror(clean.mirror, clean.deletedAt === null ? clean.value : null)
  notifySubscribers(profileSubscribers, clean.key, clean.value, clean.deletedAt !== null)

  const targetProfileId = activeRuntimeProfileId
  if (targetProfileId) {
    postBroadcast({ kind: 'profile-put', profileId: targetProfileId, record: clean })
    enqueueIdbWrite(async () => {
      const db = await openProfileDatabase(targetProfileId)
      await idbPut(db, PROFILE_STORES.settings, clean)
    })
  }
}

export function getDeviceSettingRecord<T = unknown>(key: string): DeviceSettingRecord<T> | undefined {
  return deviceCache.get(key) as DeviceSettingRecord<T> | undefined
}

export function getDeviceSettingValue<T = unknown>(key: string): T | undefined {
  const record = deviceCache.get(key)
  return record ? cloneSafe(record.value as T) : undefined
}

export function setDeviceSettingValue<T>(key: string, value: T): DeviceSettingRecord<T> {
  const definition = deviceSettingDefinition(key)
  const record: DeviceSettingRecord<T> = {
    key,
    namespace: definition.feature,
    value: cloneSafe(value),
    updatedAt: Date.now(),
  }
  deviceCache.set(key, record)
  notifySubscribers(deviceSubscribers, key, record.value, false)
  postBroadcast({ kind: 'device-put', record })
  enqueueIdbWrite(async () => {
    const db = await openDeviceDatabase()
    await idbPut(db, DEVICE_STORES.deviceSettings, record)
  })
  return record
}

export function deleteDeviceSetting(key: string): void {
  deviceCache.delete(key)
  notifySubscribers(deviceSubscribers, key, undefined, true)
  postBroadcast({ kind: 'device-delete', key })
  enqueueIdbWrite(async () => {
    const db = await openDeviceDatabase()
    await idbDelete(db, DEVICE_STORES.deviceSettings, key)
  })
}

export async function clearActiveProfileSettings(): Promise<void> {
  profileCache.clear()
  const targetProfileId = activeRuntimeProfileId
  if (targetProfileId && isIndexedDbAvailable()) {
    const db = await openProfileDatabase(targetProfileId)
    await idbClear(db, PROFILE_STORES.settings)
  }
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

  const registry = scope === 'profile' ? profileSubscribers : deviceSubscribers
  let unsubscribeCurrent: (() => void) | undefined

  const subscribeKey = (targetKey: string) => {
    unsubscribeCurrent?.()
    if (options?.listenToChanges === false)
      return
    let set = registry.get(targetKey)
    if (!set) {
      set = new Set()
      registry.set(targetKey, set)
    }
    const listener = (incoming: unknown, deleted: boolean) => {
      if (writingSelf)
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
    set.add(listener)
    unsubscribeCurrent = () => {
      set?.delete(listener)
      if (set && set.size === 0)
        registry.delete(targetKey)
    }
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

export type DisplayModelSettingsScope = 'live2d' | 'three' | 'mmd' | 'spine' | 'tachie'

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
