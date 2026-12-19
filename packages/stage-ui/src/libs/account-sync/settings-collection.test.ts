import type { RemoteDocument, SyncState } from '../document-sync'

import { defineProfileSetting, defineProfileSettingFamily, SettingsRuntime } from '@proj-airi/stage-shared/storage'
import { describe, expect, it, vi } from 'vitest'

import { reconcile } from '../document-sync'
import { applySettingDocuments, createSettingsCollection, readSettingDocuments, settingFieldKey, settingKeyOfField } from './settings-collection'

const LANGUAGE = defineProfileSetting('sync-test', 'language', { syncGroup: 'preferences' })
const SEND_MODE = defineProfileSetting('sync-test', 'send-mode', { syncGroup: 'preferences' })
const API_KEY = defineProfileSetting('sync-test', 'api-key', { syncGroup: 'providers', secret: true })
const PROVIDER = defineProfileSetting('sync-test', 'provider', { syncGroup: 'providers' })
const SWITCHES = defineProfileSetting('sync-test', 'switches', { syncGroup: 'none' })
const modelSetting = defineProfileSettingFamily('sync-test-model', { syncGroup: 'characters' })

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
    expect(settingKeyOfField('/a/b/c')).toBeUndefined()
  })
})

describe('readSettingDocuments', () => {
  it('groups the settings and leaves out secrets, device settings, and groups whose switch is off', () => {
    const runtime = new SettingsRuntime()
    runtime.setProfileValue(LANGUAGE, 'zh-Hans')
    runtime.setProfileValue(API_KEY, 'secret-value')
    runtime.setProfileValue(PROVIDER, 'openai')
    runtime.setProfileValue(SWITCHES, { characters: false })
    runtime.setProfileValue(modelSetting('model-1.scale'), 1.5)

    expect(readSettingDocuments(runtime, ALL_GROUPS)).toEqual({
      preferences: { '/sync-test/language': 'zh-Hans' },
      providers: { '/sync-test/provider': 'openai' },
      characters: { '/sync-test-model/model-1.scale': 1.5 },
    })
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

  it('never writes a secret or a setting of another group from the account', () => {
    const runtime = new SettingsRuntime()
    applySettingDocuments(runtime, { providers: { '/sync-test/api-key': 'from-account' }, preferences: { '/sync-test/provider': 'x' } })

    expect(runtime.getProfileRecord(API_KEY)).toBeUndefined()
    expect(runtime.getProfileRecord(PROVIDER)).toBeUndefined()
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
