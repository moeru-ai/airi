import type { SettingDocumentId } from '@proj-airi/server-sdk-shared/v2'
import type { SettingRecord, SettingsRuntime } from '@proj-airi/stage-shared/storage'

import type { DocumentFields } from '../document-sync'
import type { DocumentCollection } from './document-collection'

import { settingDocumentIds } from '@proj-airi/server-sdk-shared/v2'
import { findProfileSettingDefinition } from '@proj-airi/stage-shared/storage'
import { isEqual } from 'es-toolkit'

import { SETTINGS_FEED } from './document-feed'

/** One part of a field key. It matches the check of the API in `services/domain/account-documents.ts`. */
const FIELD_KEY_PART = /^[\w.:~-]{1,128}$/
const FIELD_KEY = /^\/([^/]+)\/([^/]+)$/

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

/** The feature and the stored key of a field key, or `undefined` for a key of another shape. */
export function settingKeyOfField(fieldKey: string): { feature: string, key: string } | undefined {
  const match = FIELD_KEY.exec(fieldKey)
  if (!match)
    return undefined
  return { feature: match[1], key: `${match[1]}.${match[2]}` }
}

/** The group, the secret mark, and the feature of a stored setting. The declaration decides, and the stored row is for a setting of a newer client. */
function syncShapeOf(record: SettingRecord) {
  const definition = findProfileSettingDefinition(record.key)
  return {
    group: definition?.syncGroup ?? record.syncGroup,
    secret: definition?.secret ?? record.secret,
    feature: definition?.feature ?? record.namespace,
  }
}

/** The settings of each group as account documents: one field for each setting. Secrets and `none` never leave. */
export function readSettingDocuments(source: SettingsSource, groups: ReadonlySet<string>): Record<string, DocumentFields> {
  // A group without settings is still a document. Without it, the merge takes the account copy back, and the removal
  // of the last setting of a group never reaches the account.
  const documents: Record<string, DocumentFields> = Object.fromEntries([...groups].filter(isSettingDocumentId).map(group => [group, {}]))
  for (const record of source.listProfileRecords()) {
    const { group, secret, feature } = syncShapeOf(record)
    // A field value must not be null, see `libs/document-sync`. A null setting is the same as no setting.
    if (secret || !isSettingDocumentId(group) || !groups.has(group) || record.value === null || record.value === undefined)
      continue
    const fieldKey = settingFieldKey(feature, record.key)
    if (!fieldKey)
      continue
    documents[group][fieldKey] = record.value
  }
  return documents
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
export function applySettingDocuments(source: SettingsSource, upserts: Record<string, DocumentFields>, now = Date.now()): string[] {
  const rejected: string[] = []
  const current = readSettingDocuments(source, new Set(Object.keys(upserts)))
  for (const [group, fields] of Object.entries(upserts)) {
    if (!isSettingDocumentId(group))
      continue
    const local = current[group] ?? {}
    const written: Record<string, unknown> = {}

    for (const [fieldKey, value] of Object.entries(fields)) {
      const parsed = settingKeyOfField(fieldKey)
      if (!parsed || isEqual(local[fieldKey], value))
        continue
      const definition = findProfileSettingDefinition(parsed.key)
      // A setting that is a secret, or that belongs to another group on this client, never takes an account value.
      // The next run finds it missing here, and removes it from the account document.
      if (definition && (definition.secret || definition.syncGroup !== group))
        continue
      source.applyRemote({
        key: parsed.key,
        namespace: definition?.feature ?? parsed.feature,
        value,
        revision: 0,
        dirty: 0,
        syncGroup: group,
        secret: false,
        updatedAt: newerThan(source, parsed.key, now),
        deletedAt: null,
      })
      written[parsed.key] = value
    }

    for (const fieldKey of Object.keys(local)) {
      const parsed = settingKeyOfField(fieldKey)
      if (!parsed || fieldKey in fields)
        continue
      const stored = source.getProfileRecord(parsed.key)
      if (!stored)
        continue
      source.applyRemote({ ...stored, value: null, dirty: 0, updatedAt: newerThan(source, parsed.key, now), deletedAt: now })
      written[parsed.key] = undefined
    }

    // `applyRemote` keeps a local change that is newer than the account version. The run then compares this group again.
    const took = Object.entries(written).every(([key, value]) => isEqual(source.getProfileRecord(key)?.value, value))
    if (!took)
      rejected.push(group)
  }
  return rejected
}

/**
 * The settings as a field-sync feature: one account document for each sync group, one field for each setting.
 *
 * Two devices that change two settings both keep their change. Two devices that change one setting keep the account
 * value, so the settings need no conflict copy. A device that has never synced has no sync state, so each of its
 * settings that the account also has takes the account value: a new device looks like the old one.
 *
 * The removal of a whole group, for example after the account deleted its data, leaves the settings of the device.
 */
export function createSettingsCollection(options: {
  source: SettingsSource
  /** The groups whose sync switch is on. */
  groups: () => ReadonlySet<SettingDocumentId>
  isEnabled: () => boolean
  now?: () => number
}): DocumentCollection {
  const { source, groups } = options
  return {
    feed: SETTINGS_FEED,
    path: '/api/v1/settings',
    isEnabled: options.isEnabled,
    documentIds: groups,
    readLocal: () => readSettingDocuments(source, groups()),
    // A group is never deleted. A setting that goes is a removed field.
    readDeleted: () => new Set(),
    async applyLocal(changes) {
      return { rejected: applySettingDocuments(source, changes.upserts, (options.now ?? Date.now)()) }
    },
  }
}
