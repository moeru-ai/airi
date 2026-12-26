import type { AntiFoucMirrorKey } from './anti-fouc'

/** The account sync switch that a profile setting follows. `none` keeps the setting on the device of the profile. */
export type SettingsSyncGroup = 'preferences' | 'providers' | 'characters' | 'none'

/**
 * Syncs each entry of a setting whose value is a record as its own account field, so two devices that change two
 * entries both keep their change. The account field of an entry is `/<feature>/<name>/<entry id>`.
 */
export interface SettingEntrySync {
  /** The value that the account keeps for an entry, or `undefined` to keep the entry on this device only. */
  toAccount: (entry: unknown, id: string) => unknown
  /**
   * The local entry for an account value. `current` is the local entry with the same id, so the entry can keep its
   * device-only parts. `undefined` leaves the entry out.
   */
  fromAccount: (value: unknown, id: string, current: unknown) => unknown
}

export interface ProfileSettingOptions {
  syncGroup: SettingsSyncGroup
  /** The value is a credential. The account stores it sealed, and the server never sends it over the socket. */
  secret?: boolean
  /** The value is also written to this `localStorage` key, so the first frame paints with it. */
  mirror?: AntiFoucMirrorKey
  /** Syncs each entry of the record value as one account field. Without it, the whole value is one field. */
  entries?: SettingEntrySync
}

export interface ProfileSettingDefinition extends Required<Pick<ProfileSettingOptions, 'syncGroup' | 'secret'>> {
  scope: 'profile'
  key: string
  feature: string
  mirror?: AntiFoucMirrorKey
  entries?: SettingEntrySync
}

export interface DeviceSettingDefinition {
  scope: 'device'
  key: string
  feature: string
}

export type SettingDefinition = ProfileSettingDefinition | DeviceSettingDefinition

/** A setting that is read or written before the feature that owns it declared it. */
export class UndeclaredSettingError extends Error {
  constructor(scope: 'profile' | 'device', key: string) {
    super(`The ${scope} setting "${key}" is not declared. Declare it next to the code that owns it with define${scope === 'profile' ? 'Profile' : 'Device'}Setting().`)
    this.name = 'UndeclaredSettingError'
  }
}

/** Two features declared one key with different options. */
export class ConflictingSettingError extends Error {
  constructor(key: string) {
    super(`The setting "${key}" is declared twice with different options.`)
    this.name = 'ConflictingSettingError'
  }
}

const profileSettings = new Map<string, ProfileSettingDefinition>()
const deviceSettings = new Map<string, DeviceSettingDefinition>()
/** Families of keys that a feature builds at run time, for example one key for each display model. Keyed by prefix. */
const profileFamilies = new Map<string, ProfileSettingDefinition>()
const deviceFamilies = new Map<string, DeviceSettingDefinition>()

function sameDefinition(a: SettingDefinition, b: SettingDefinition) {
  // `entries` holds functions, which JSON leaves out. Two declarations must both have it or both lack it.
  const entriesOf = (definition: SettingDefinition) => definition.scope === 'profile' && Boolean(definition.entries)
  return JSON.stringify(a) === JSON.stringify(b) && entriesOf(a) === entriesOf(b)
}

function register<T extends SettingDefinition>(map: Map<string, T>, definition: T) {
  const existing = map.get(definition.key)
  if (existing && !sameDefinition(existing, definition))
    throw new ConflictingSettingError(definition.key)
  map.set(definition.key, definition)
  return definition.key
}

function profileDefinition(feature: string, name: string, options: ProfileSettingOptions): ProfileSettingDefinition {
  return {
    scope: 'profile',
    key: `${feature}.${name}`,
    feature,
    syncGroup: options.syncGroup,
    secret: options.secret ?? false,
    ...(options.mirror ? { mirror: options.mirror } : {}),
    ...(options.entries ? { entries: options.entries } : {}),
  }
}

/**
 * Declares a setting of the local profile. Call it next to the code that owns the setting, at module load.
 *
 * Returns the stored key, `<feature>.<name>`. Declaring the same key again with the same options does nothing,
 * so two apps that ship the same feature can both declare it.
 *
 * @example
 * const SEND_MODE_SETTING = defineProfileSetting('chat', 'send-mode', { syncGroup: 'preferences' })
 * const sendMode = useProfileSetting(SEND_MODE_SETTING, 'enter')
 */
export function defineProfileSetting(feature: string, name: string, options: ProfileSettingOptions): string {
  return register(profileSettings, profileDefinition(feature, name, options))
}

/** Declares a setting that stays on this device and never syncs. See {@link defineProfileSetting}. */
export function defineDeviceSetting(feature: string, name: string): string {
  return register(deviceSettings, { scope: 'device', key: `${feature}.${name}`, feature })
}

/**
 * Declares a family of profile settings whose names the feature builds at run time, for example one setting for each
 * display model. Returns a function that gives the stored key of one member.
 *
 * @example
 * const modelSettingKey = defineProfileSettingFamily('avatar-model', { syncGroup: 'characters' })
 * useProfileSetting(modelSettingKey(`${modelId}.camera`), defaults)
 */
export function defineProfileSettingFamily(feature: string, options: ProfileSettingOptions): (name: string) => string {
  const definition = profileDefinition(feature, '', options)
  register(profileFamilies, { ...definition, key: `${feature}.` })
  return name => `${feature}.${name}`
}

/** Declares a family of device settings. See {@link defineProfileSettingFamily}. */
export function defineDeviceSettingFamily(feature: string): (name: string) => string {
  register(deviceFamilies, { scope: 'device', key: `${feature}.`, feature })
  return name => `${feature}.${name}`
}

function findFamily<T extends SettingDefinition>(families: Map<string, T>, key: string): T | undefined {
  for (const [prefix, family] of families) {
    if (key.startsWith(prefix) && key.length > prefix.length)
      return family
  }
  return undefined
}

/**
 * The declaration of a profile setting, or `undefined` when no feature on this client declared it. A record that
 * another device sent can name such a key, for example a setting of a newer version.
 */
export function findProfileSettingDefinition(key: string): ProfileSettingDefinition | undefined {
  const exact = profileSettings.get(key)
  if (exact)
    return exact
  const family = findFamily(profileFamilies, key)
  return family ? { ...family, key } : undefined
}

/** The declaration of a profile setting. Throws {@link UndeclaredSettingError} for a key that no feature declared. */
export function profileSettingDefinition(key: string): ProfileSettingDefinition {
  const definition = findProfileSettingDefinition(key)
  if (!definition)
    throw new UndeclaredSettingError('profile', key)
  return definition
}

/** The declaration of a device setting. Throws {@link UndeclaredSettingError} for a key that no feature declared. */
export function deviceSettingDefinition(key: string): DeviceSettingDefinition {
  const exact = deviceSettings.get(key)
  if (exact)
    return exact
  const family = findFamily(deviceFamilies, key)
  if (family)
    return { ...family, key }
  throw new UndeclaredSettingError('device', key)
}
