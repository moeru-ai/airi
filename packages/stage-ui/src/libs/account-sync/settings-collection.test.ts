import type { RemoteDocument, SyncState } from '../document-sync'

import { defineProfileSetting, defineProfileSettingFamily, SettingsRuntime } from '@proj-airi/stage-shared/storage'
import { describe, expect, it, vi } from 'vitest'

import { reconcile } from '../document-sync'
import { applySettingDocuments, createSettingsCollection, isSecretSettingField, readSettingDocuments, settingFieldKey, settingKeyOfField } from './settings-collection'

const LANGUAGE = defineProfileSetting('sync-test', 'language', { syncGroup: 'preferences' })
const SEND_MODE = defineProfileSetting('sync-test', 'send-mode', { syncGroup: 'preferences' })
const API_KEY = defineProfileSetting('sync-test', 'api-key', { syncGroup: 'providers', secret: true })
const PROVIDER = defineProfileSetting('sync-test', 'provider', { syncGroup: 'providers' })
const SWITCHES = defineProfileSetting('sync-test', 'switches', { syncGroup: 'none' })
const modelSetting = defineProfileSettingFamily('sync-test-model', { syncGroup: 'characters' })
/** Each entry syncs as its own field. The `status` stays on the device, and an entry marked `local` never leaves. */
const CONNECTIONS = defineProfileSetting('sync-test', 'connections', {
  syncGroup: 'providers',
  secret: true,
  entries: {
    toAccount: (entry) => {
      const { status: _status, local, ...rest } = entry as { status?: string, local?: boolean, key: string }
      return local ? undefined : rest
    },
    fromAccount: (value, _id, current) => ({ ...(value as object), status: (current as { status?: string } | undefined)?.status ?? 'new' }),
  },
})

const ALL_GROUPS = new Set(['preferences', 'characters', 'providers'] as const)

function documentOf(id: string, fields: Record<string, unknown>, revision = 1): RemoteDocument {
  return { id, revision, deletedAt: null, fields: Object.entries(fields).map(([key, value]) => ({ key, revision, value })) }
}

function syncedState(documents: RemoteDocument[]): SyncState {
  return {
    documents: Object.fromEntries(documents.map(document => [document.id, {
      revision: document.revision,
      fields: Object.fromEntries(document.fields.map(field => [field.key, { revision: field.revision, value: field.value }])),
    }])),
  }
}

describe('setting field keys', () => {
  it('maps a stored key to a field key and back', () => {
    expect(settingFieldKey('sync-test', LANGUAGE)).toBe('/sync-test/language')
    expect(settingFieldKey('sync-test-model', modelSetting('model-1.live2d.scale'))).toBe('/sync-test-model/model-1.live2d.scale')
    expect(settingKeyOfField('/sync-test-model/model-1.live2d.scale')).toEqual({ feature: 'sync-test-model', key: 'sync-test-model.model-1.live2d.scale' })
  })

  it('keeps a key that the API refuses on the device', () => {
    expect(settingFieldKey('sync-test', 'sync-test.a b')).toBeUndefined()
    expect(settingFieldKey('sync-test', 'other.name')).toBeUndefined()
    expect(settingKeyOfField('/a/b/c/d')).toBeUndefined()
    expect(settingKeyOfField('/sync-test/connections/c1')).toEqual({ feature: 'sync-test', key: 'sync-test.connections', entry: 'c1' })
  })
})

describe('readSettingDocuments', () => {
  it('groups the settings with the secrets, and leaves out device settings and groups whose switch is off', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(LANGUAGE, 'zh-Hans')
    runtime.setProfileValue(API_KEY, 'secret-value')
    runtime.setProfileValue(PROVIDER, 'openai')
    runtime.setProfileValue(SWITCHES, { characters: false })
    runtime.setProfileValue(modelSetting('model-1.scale'), 1.5)

    expect(readSettingDocuments(runtime, ALL_GROUPS)).toEqual({
      preferences: { '/sync-test/language': 'zh-Hans' },
      providers: { '/sync-test/provider': 'openai', '/sync-test/api-key': 'secret-value' },
      characters: { '/sync-test-model/model-1.scale': 1.5 },
    })
    expect(isSecretSettingField(runtime, '/sync-test/api-key')).toBe(true)
    expect(isSecretSettingField(runtime, '/sync-test/provider')).toBe(false)
    expect(readSettingDocuments(runtime, new Set(['preferences']))).toEqual({
      preferences: { '/sync-test/language': 'zh-Hans' },
    })
  })

  it('keeps an empty group, so the removal of its last setting reaches the account', () => {
    const runtime = new SettingsRuntime()
    const synced = documentOf('preferences', { '/sync-test/language': 'en' })
    const local = readSettingDocuments(runtime, new Set(['preferences']))

    expect(local).toEqual({ preferences: {} })
    const plan = reconcile({ local, deleted: new Set(), state: syncedState([synced]), remote: { documents: [synced] } })
    expect(plan.pushes).toEqual([{ documentId: 'preferences', fields: [{ key: '/sync-test/language', baseRevision: 1, removed: true }] }])
  })
})

describe('settings that do not sync now', () => {
  /** Plain settings sync, and credentials stay on the device, as with the switch of API keys off. */
  const noSecrets = (_group: string, secret: boolean) => !secret

  it('leaves the credentials out of the account documents', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(API_KEY, 'secret-value')
    runtime.setProfileValue(PROVIDER, 'openai')
    runtime.setProfileValue(CONNECTIONS, { c1: { key: 'k1' } })

    expect(readSettingDocuments(runtime, ALL_GROUPS, noSecrets)).toEqual({
      preferences: {},
      characters: {},
      providers: { '/sync-test/provider': 'openai' },
    })
  })

  it('keeps a local credential that the account document does not carry', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(API_KEY, 'local-key')
    runtime.setProfileValue(CONNECTIONS, { c1: { key: 'k1' } })

    applySettingDocuments(runtime, { providers: { '/sync-test/provider': 'anthropic' } }, Date.now(), noSecrets)

    expect(runtime.getProfileValue(PROVIDER)).toBe('anthropic')
    expect(runtime.getProfileValue(API_KEY)).toBe('local-key')
    expect(runtime.getProfileValue(CONNECTIONS)).toEqual({ c1: { key: 'k1' } })
  })

  it('never takes a credential from the account', () => {
    const runtime = new SettingsRuntime()

    applySettingDocuments(runtime, { providers: { '/sync-test/api-key': 'from-account' } }, Date.now(), noSecrets)

    expect(runtime.getProfileRecord(API_KEY)).toBeUndefined()
  })

  it('hides the credential fields from the run', () => {
    const runtime = new SettingsRuntime()
    const collection = createSettingsCollection({ source: runtime, groups: () => ALL_GROUPS, syncs: noSecrets, isEnabled: () => true })

    expect(collection.isFieldSynced?.('providers', '/sync-test/api-key')).toBe(false)
    expect(collection.isFieldSynced?.('providers', '/sync-test/connections/c1')).toBe(false)
    expect(collection.isFieldSynced?.('providers', '/sync-test/provider')).toBe(true)
  })
})

describe('applySettingDocuments', () => {
  it('writes the account values and removes the settings that the group lost', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(LANGUAGE, 'en')
    runtime.setProfileValue(SEND_MODE, 'enter')

    const rejected = applySettingDocuments(runtime, { preferences: { '/sync-test/language': 'zh-Hans' } })

    expect(rejected).toEqual([])
    expect(runtime.getProfileValue(LANGUAGE)).toBe('zh-Hans')
    expect(runtime.getProfileRecord(SEND_MODE)).toBeUndefined()
    expect(runtime.getProfileRecord(LANGUAGE)?.dirty).toBe(0)
  })

  it('writes a secret from the account, and never a setting of another group', () => {
    const runtime = new SettingsRuntime()
    applySettingDocuments(runtime, { providers: { '/sync-test/api-key': 'from-account' }, preferences: { '/sync-test/provider': 'x' } })

    expect(runtime.getProfileValue(API_KEY)).toBe('from-account')
    expect(runtime.getProfileRecord(API_KEY)?.secret).toBe(true)
    expect(runtime.getProfileRecord(PROVIDER)).toBeUndefined()
  })

  it('syncs each entry of a setting as one field, and keeps the device-only parts', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(CONNECTIONS, {
      c1: { key: 'k1', status: 'ok' },
      c2: { key: 'k2', status: 'ok' },
      device: { key: 'kd', local: true },
    })

    expect(readSettingDocuments(runtime, new Set(['providers'])).providers).toEqual({
      '/sync-test/connections/c1': { key: 'k1' },
      '/sync-test/connections/c2': { key: 'k2' },
    })
    expect(isSecretSettingField(runtime, '/sync-test/connections/c1')).toBe(true)

    // The account changed c1, removed c2, and added c3.
    applySettingDocuments(runtime, { providers: { '/sync-test/connections/c1': { key: 'k1-new' }, '/sync-test/connections/c3': { key: 'k3' } } })

    expect(runtime.getProfileValue(CONNECTIONS)).toEqual({
      c1: { key: 'k1-new', status: 'ok' },
      c3: { key: 'k3', status: 'new' },
      device: { key: 'kd', local: true },
    })
  })

  it('keeps the device-only entries when the account has no entry of the setting', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(CONNECTIONS, { c1: { key: 'k1' }, device: { key: 'kd', local: true } })

    applySettingDocuments(runtime, { providers: {} })

    expect(runtime.getProfileValue(CONNECTIONS)).toEqual({ device: { key: 'kd', local: true } })
  })

  it('keeps the entries of a setting of a newer client as the account has them', () => {
    const runtime = new SettingsRuntime()
    applySettingDocuments(runtime, { preferences: { '/newer-feature/items/a': 1, '/newer-feature/items/b': 2 } })

    expect(runtime.getProfileValue('newer-feature.items')).toEqual({ a: 1, b: 2 })
    expect(readSettingDocuments(runtime, ALL_GROUPS).preferences).toEqual({ '/newer-feature/items/a': 1, '/newer-feature/items/b': 2 })
  })

  it('keeps a setting of a newer client as a stored row, so it syncs back unchanged', () => {
    const runtime = new SettingsRuntime()
    applySettingDocuments(runtime, { preferences: { '/newer-feature/option': true } })

    expect(runtime.getProfileValue('newer-feature.option')).toBe(true)
    expect(readSettingDocuments(runtime, ALL_GROUPS).preferences).toEqual({ '/newer-feature/option': true })
  })
})

describe('createSettingsCollection with the field merge', () => {
  it('takes the account value on a device that never synced, and sends the settings the account lacks', () => {
    const runtime = new SettingsRuntime()
    // The new device has a value of its own for the language, and a send mode that the account lacks.
    runtime.setProfileValue(LANGUAGE, 'en')
    runtime.setProfileValue(SEND_MODE, 'enter')
    const collection = createSettingsCollection({ source: runtime, groups: () => ALL_GROUPS, isEnabled: () => true })

    const plan = reconcile({
      local: collection.readLocal(),
      deleted: collection.readDeleted({ documents: {} }),
      state: { documents: {} },
      remote: { documents: [documentOf('preferences', { '/sync-test/language': 'zh-Hans' })] },
    })

    expect(plan.upserts.preferences).toEqual({ '/sync-test/language': 'zh-Hans', '/sync-test/send-mode': 'enter' })
    expect(plan.pushes).toEqual([{ documentId: 'preferences', fields: [{ key: '/sync-test/send-mode', baseRevision: 0, value: 'enter' }] }])
  })

  it('keeps both changes when two devices changed two entries of one setting', () => {
    const runtime = new SettingsRuntime()
    const synced = documentOf('providers', { '/sync-test/connections/c1': { key: 'k1' }, '/sync-test/connections/c2': { key: 'k2' } })
    runtime.setProfileValue(CONNECTIONS, { c1: { key: 'k1' }, c2: { key: 'k2-here' } })
    const collection = createSettingsCollection({ source: runtime, groups: () => ALL_GROUPS, isEnabled: () => true })

    const remote = documentOf('providers', { '/sync-test/connections/c1': { key: 'k1-there' }, '/sync-test/connections/c2': { key: 'k2' } }, 2)
    remote.fields[1].revision = 1
    const plan = reconcile({ local: collection.readLocal(), deleted: new Set(), state: syncedState([synced]), remote: { documents: [remote] } })

    expect(plan.upserts.providers).toEqual({ '/sync-test/connections/c1': { key: 'k1-there' }, '/sync-test/connections/c2': { key: 'k2-here' } })
    expect(plan.pushes[0].fields).toEqual([{ key: '/sync-test/connections/c2', baseRevision: 1, value: { key: 'k2-here' } }])
  })

  it('keeps both changes when two devices changed two settings', () => {
    const runtime = new SettingsRuntime()
    const synced = documentOf('preferences', { '/sync-test/language': 'en', '/sync-test/send-mode': 'enter' })
    runtime.setProfileValue(LANGUAGE, 'en')
    runtime.setProfileValue(SEND_MODE, 'shift-enter')
    const collection = createSettingsCollection({ source: runtime, groups: () => ALL_GROUPS, isEnabled: () => true })

    const remote = documentOf('preferences', { '/sync-test/language': 'ja', '/sync-test/send-mode': 'enter' }, 2)
    remote.fields[1].revision = 1
    const plan = reconcile({ local: collection.readLocal(), deleted: new Set(), state: syncedState([synced]), remote: { documents: [remote] } })

    expect(plan.upserts.preferences).toEqual({ '/sync-test/language': 'ja', '/sync-test/send-mode': 'shift-enter' })
    expect(plan.pushes[0].fields).toEqual([{ key: '/sync-test/send-mode', baseRevision: 1, value: 'shift-enter' }])
    expect(plan.conflictCopies).toEqual([])
  })

  it('leaves the documents of a group whose switch is off out of the local side', async () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(PROVIDER, 'openai')
    const groups = vi.fn(() => new Set(['preferences'] as const))
    const collection = createSettingsCollection({ source: runtime, groups, isEnabled: () => true })

    expect(collection.readLocal()).toEqual({ preferences: {} })
    expect(collection.documentIds?.()).toEqual(new Set(['preferences']))
  })
})
