import type { SettingDocumentId } from '@proj-airi/server-sdk-shared/v2'
import type { ProfileSettingDefinition, SettingEntrySync, SettingRecord, SettingsRuntime } from '@proj-airi/stage-shared/storage'

import type { DocumentFields } from '../document-sync'
import type { DocumentCollection } from './document-collection'

import { settingDocumentIds } from '@proj-airi/server-sdk-shared/v2'
import { findProfileSettingDefinition } from '@proj-airi/stage-shared/storage'
import { isEqual, isPlainObject } from 'es-toolkit'

import { SETTINGS_FEED } from './document-feed'

/** One part of a field key. It matches the check of the API in `services/domain/account-documents.ts`. */
const FIELD_KEY_PART = /^[\w.:~-]{1,128}$/
/** `/<feature>/<name>`, or `/<feature>/<name>/<entry>` for one entry of a setting that syncs its entries. */
const FIELD_KEY = /^\/([^/]+)\/([^/]+)(?:\/([^/]+))?$/

/**
 * The entry sync of a setting that a newer client declared. This client keeps each entry as the account has it, so
 * the next run does not remove the entries from the account.
 */
const KEEP_ENTRIES: SettingEntrySync = {
  toAccount: entry => entry,
  fromAccount: value => value,
}

/** The settings runtime of the window, or a second one in tests. */
export type SettingsSource = Pick<SettingsRuntime, 'listProfileRecords' | 'getProfileRecord' | 'applyRemote'>

/** The account document of a setting group. A group named `none` stays on the device. */
function isSettingDocumentId(value: string): value is SettingDocumentId {
  return (settingDocumentIds as readonly string[]).includes(value)
}

/**
 * The field key of a setting: `/<feature>/<name>` for the stored key `<feature>.<name>`. A key that the API does not
 * accept stays on the device.
 */
export function settingFieldKey(feature: string, key: string): string | undefined {
  const name = key.slice(feature.length + 1)
  if (!key.startsWith(`${feature}.`) || !FIELD_KEY_PART.test(feature) || !FIELD_KEY_PART.test(name))
    return undefined
  return `/${feature}/${name}`
}

/**
 * The feature and the stored key of a field key, and the entry id for one entry of a setting, or `undefined` for a
 * key of another shape.
 */
export function settingKeyOfField(fieldKey: string): { feature: string, key: string, entry?: string } | undefined {
  const match = FIELD_KEY.exec(fieldKey)
  if (!match)
    return undefined
  return { feature: match[1], key: `${match[1]}.${match[2]}`, ...(match[3] !== undefined ? { entry: match[3] } : {}) }
}

/** The group, the secret mark, the feature, and the entry sync of a stored setting. The declaration decides, and the stored row is for a setting of a newer client. */
function syncShapeOf(record: SettingRecord) {
  const definition = findProfileSettingDefinition(record.key)
  return {
    group: definition?.syncGroup ?? record.syncGroup,
    secret: definition?.secret ?? record.secret,
    feature: definition?.feature ?? record.namespace,
    entries: definition ? definition.entries : record.syncEntries ? KEEP_ENTRIES : undefined,
  }
}

/** The account fields of one setting: one field, or one field for each entry that leaves the device. */
function fieldsOfSetting(fieldKey: string, value: unknown, entries: SettingEntrySync | undefined): DocumentFields {
  if (!entries)
    return { [fieldKey]: value }
  const fields: DocumentFields = {}
  if (!isPlainObject(value))
    return fields
  for (const [id, entry] of Object.entries(value)) {
    const accountValue = FIELD_KEY_PART.test(id) ? entries.toAccount(entry, id) : undefined
    // A field value must not be null, see `libs/document-sync`.
    if (accountValue !== undefined && accountValue !== null)
      fields[`${fieldKey}/${id}`] = accountValue
  }
  return fields
}

/**
 * Whether a setting syncs now, by its group and its secret mark. The sync switches decide. Without it, each setting
 * of the given groups syncs.
 */
export type SettingSyncFilter = (group: SettingDocumentId, secret: boolean) => boolean

/** The settings of each group as account documents: one field for each setting or entry. Settings of `none` never leave. */
export function readSettingDocuments(source: SettingsSource, groups: ReadonlySet<string>, syncs?: SettingSyncFilter): Record<string, DocumentFields> {
  // A group without settings is still a document. Without it, the merge takes the account copy back, and the removal
  // of the last setting of a group never reaches the account.
  const documents: Record<string, DocumentFields> = Object.fromEntries([...groups].filter(isSettingDocumentId).map(group => [group, {}]))
  for (const record of source.listProfileRecords()) {
    const { group, secret, feature, entries } = syncShapeOf(record)
    // A field value must not be null, see `libs/document-sync`. A null setting is the same as no setting.
    if (!isSettingDocumentId(group) || !groups.has(group) || record.value === null || record.value === undefined)
      continue
    // A setting that does not sync now is not read. Then the run neither sends it nor counts it as removed.
    if (syncs && !syncs(group, secret))
      continue
    const fieldKey = settingFieldKey(feature, record.key)
    if (!fieldKey)
      continue
    Object.assign(documents[group], fieldsOfSetting(fieldKey, record.value, entries))
  }
  return documents
}

/**
 * Whether a field of a setting document holds a credential. The account stores such a field sealed.
 * A field of a setting that this client did not declare keeps the mark of its stored row.
 */
export function isSecretSettingField(source: Pick<SettingsSource, 'getProfileRecord'>, fieldKey: string): boolean {
  const parsed = settingKeyOfField(fieldKey)
  if (!parsed)
    return false
  return findProfileSettingDefinition(parsed.key)?.secret ?? source.getProfileRecord(parsed.key)?.secret ?? false
}

/**
 * The value of a setting from its account fields. A setting that syncs its entries keeps its device-only entries,
 * and each account entry passes `fromAccount`.
 */
function valueOfSetting(fields: Array<[fieldKey: string, value: unknown, entry: string | undefined]>, current: unknown, entries: SettingEntrySync | undefined): unknown {
  if (!entries)
    return fields.find(([, , entry]) => entry === undefined)?.[1]
  const local = isPlainObject(current) ? current : {}
  const next: Record<string, unknown> = {}
  for (const [id, entry] of Object.entries(local)) {
    if (entries.toAccount(entry, id) === undefined)
      next[id] = entry
  }
  for (const [, value, id] of fields) {
    if (id === undefined)
      continue
    const entry = entries.fromAccount(value, id, local[id])
    if (entry !== undefined)
      next[id] = entry
  }
  return next
}

/** The entry sync of a setting, from its declaration or from the shape of its account fields. */
function entriesOf(definition: ProfileSettingDefinition | undefined, fields: Array<[string, unknown, string | undefined]>): SettingEntrySync | undefined {
  if (definition)
    return definition.entries
  return fields.some(([, , entry]) => entry !== undefined) ? KEEP_ENTRIES : undefined
}

/**
 * A time after the stored version of a setting. The sync compared the local value in this task, so the account value
 * replaces it, also when a burst of writes moved the local clock of the settings ahead of `now`.
 */
function newerThan(source: SettingsSource, key: string, now: number) {
  return Math.max(now, (source.getProfileRecord(key)?.updatedAt ?? 0) + 1)
}

/**
 * Writes the account version of each group to the settings. A setting that the group no longer has goes.
 *
 * @returns The groups whose write did not take, for example because a newer local write landed first.
 */
export function applySettingDocuments(source: SettingsSource, upserts: Record<string, DocumentFields>, now = Date.now(), syncs?: SettingSyncFilter): string[] {
  const rejected: string[] = []
  // A setting that does not sync now is not in the upserts. Reading it here would remove it from the device.
  const current = readSettingDocuments(source, new Set(Object.keys(upserts)), syncs)
  for (const [group, fields] of Object.entries(upserts)) {
    if (!isSettingDocumentId(group))
      continue
    const local = current[group] ?? {}
    const written: Record<string, unknown> = {}

    // The fields of each setting: one field, or one for each entry.
    const accountFields = new Map<string, { feature: string, fields: Array<[string, unknown, string | undefined]> }>()
    for (const [fieldKey, value] of Object.entries(fields)) {
      const parsed = settingKeyOfField(fieldKey)
      if (!parsed)
        continue
      const setting = accountFields.get(parsed.key) ?? { feature: parsed.feature, fields: [] }
      setting.fields.push([fieldKey, value, parsed.entry])
      accountFields.set(parsed.key, setting)
    }
    const localKeys = new Set(Object.keys(local).flatMap(fieldKey => settingKeyOfField(fieldKey)?.key ?? []))

    for (const [key, setting] of accountFields) {
      const definition = findProfileSettingDefinition(key)
      // A setting that belongs to another group on this client never takes an account value. The next run finds it
      // missing here, and removes it from the account document.
      if (definition && definition.syncGroup !== group)
        continue
      if (syncs && !syncs(group, definition?.secret ?? source.getProfileRecord(key)?.secret ?? false))
        continue
      const entries = entriesOf(definition, setting.fields)
      const localFields = Object.fromEntries(Object.entries(local).filter(([fieldKey]) => settingKeyOfField(fieldKey)?.key === key))
      const changed = setting.fields.length !== Object.keys(localFields).length
        || setting.fields.some(([fieldKey, value]) => !isEqual(localFields[fieldKey], value))
      if (!changed)
        continue
      const stored = source.getProfileRecord(key)
      const value = valueOfSetting(setting.fields, stored?.value, entries)
      if (value === undefined)
        continue
      source.applyRemote({
        key,
        namespace: definition?.feature ?? setting.feature,
        value,
        revision: 0,
        dirty: 0,
        syncGroup: group,
        secret: definition?.secret ?? stored?.secret ?? false,
        ...(entries ? { syncEntries: true } : {}),
        updatedAt: newerThan(source, key, now),
        deletedAt: null,
      })
      written[key] = value
    }

    for (const key of localKeys) {
      if (accountFields.has(key))
        continue
      const stored = source.getProfileRecord(key)
      if (!stored)
        continue
      const definition = findProfileSettingDefinition(key)
      const entries = definition ? definition.entries : stored.syncEntries ? KEEP_ENTRIES : undefined
      // A setting that syncs its entries keeps the entries that stay on the device.
      const kept = entries ? valueOfSetting([], stored.value, entries) : undefined
      if (isPlainObject(kept) && Object.keys(kept).length > 0) {
        source.applyRemote({ ...stored, value: kept, dirty: 0, updatedAt: newerThan(source, key, now) })
        written[key] = kept
        continue
      }
      source.applyRemote({ ...stored, value: null, dirty: 0, updatedAt: newerThan(source, key, now), deletedAt: now })
      written[key] = undefined
    }

    // `applyRemote` keeps a local change that is newer than the account version. The run then compares this group again.
    const took = Object.entries(written).every(([key, value]) => isEqual(source.getProfileRecord(key)?.value, value))
    if (!took)
      rejected.push(group)
  }
  return rejected
}

/**
 * The settings as a field-sync feature: one account document for each sync group, one field for each setting, or one
 * field for each entry of a setting that declares `entries`. A secret setting goes as a sealed field: the account
 * stores it encrypted, and returns it only to its own devices.
 *
 * Two devices that change two settings both keep their change. Two devices that change one setting keep the account
 * value, so the settings need no conflict copy. A device that has never synced has no sync state, so each of its
 * settings that the account also has takes the account value: a new device looks like the old one.
 *
 * The removal of a whole group, for example after the account deleted its data, leaves the settings of the device.
 */
export function createSettingsCollection(options: {
  source: SettingsSource
  /** The groups with at least one setting that syncs now. */
  groups: () => ReadonlySet<SettingDocumentId>
  /** Whether a setting of a group syncs now, by its secret mark. Without it, each setting of the groups syncs. */
  syncs?: SettingSyncFilter
  isEnabled: () => boolean
  now?: () => number
}): DocumentCollection {
  const { source, groups, syncs } = options
  return {
    feed: SETTINGS_FEED,
    path: '/api/v1/settings',
    isEnabled: options.isEnabled,
    documentIds: groups,
    readLocal: () => readSettingDocuments(source, groups(), syncs),
    isSecretField: (_documentId, fieldKey) => isSecretSettingField(source, fieldKey),
    ...(syncs
      ? { isFieldSynced: (documentId: string, fieldKey: string) => !isSettingDocumentId(documentId) || syncs(documentId, isSecretSettingField(source, fieldKey)) }
      : {}),
    // A group is never deleted. A setting that goes is a removed field.
    readDeleted: () => new Set(),
    async applyLocal(changes) {
      return { rejected: applySettingDocuments(source, changes.upserts, (options.now ?? Date.now)(), syncs) }
    },
  }
}
