import type { WebContents } from 'electron'

import type { ElectronAuthSessionSnapshot } from '../../../shared/eventa'

import { describe, expect, it, vi } from 'vitest'

import { MemoryHost } from './memory-host'
import { MemoryProfile, verifiedProfile } from './memory-profile'

vi.mock('electron', () => ({ app: {}, dialog: {} }))

const guest: ElectronAuthSessionSnapshot = {
  user: null,
  session: null,
  token: null,
  sessionVersion: 0,
  verifiedSessionVersion: 0,
  needsLogin: false,
}
const active = {
  user: { id: 'owner' },
  session: { id: 'session', userId: 'owner' },
  token: 'test',
  sessionVersion: 2,
  verifiedSessionVersion: 2,
  needsLogin: false,
}
const selection = {
  profile: 'device',
  account: 'owner',
  scope: { user: 'profile', character: 'character', session: 'chat' },
}

describe('desktop memory identity', () => {
  it('recovers the window selection after a character switch clears the binding', async () => {
    const profile = new MemoryProfile(new MemoryHost(), '', {} as ConstructorParameters<typeof MemoryProfile>[2], () => guest)
    const sender = {} as WebContents
    const read = vi.spyOn(profile, 'read').mockResolvedValue(undefined)
    await profile.clear()
    await profile.selectForStatus(sender, 'window-session')
    expect(read).toHaveBeenCalledWith(sender, undefined, undefined, undefined, 'window-session')
    await expect(profile.selectForStatus(sender, 'invalid session')).rejects.toThrow('Invalid conversation selection')
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('requires the current verified account and its session', () => {
    expect(verifiedProfile(selection, active)).toBeDefined()
    expect(verifiedProfile(selection, guest)).toBeUndefined()
    expect(verifiedProfile(selection, { ...active, session: { userId: 'other' } })).toBeUndefined()
    expect(verifiedProfile(selection, { ...active, verifiedSessionVersion: 1 })).toBeUndefined()
    expect(verifiedProfile(selection, { ...active, needsLogin: true })).toBeUndefined()
    expect(verifiedProfile({ ...selection, account: 'other' }, active)).toBeUndefined()
  })

  it('isolates guests, signed-in profiles, characters and conversations', () => {
    const local = { ...selection, account: null }
    expect(verifiedProfile(local, active)).toBeUndefined()
    const partitions = [
      verifiedProfile(local, guest),
      verifiedProfile({ ...local, profile: 'second' }, guest),
      verifiedProfile(selection, active),
      verifiedProfile({ ...selection, scope: { ...selection.scope, character: 'second' } }, active),
      verifiedProfile({ ...selection, scope: { ...selection.scope, session: 'second' } }, active),
    ]
    expect(partitions.every(Boolean)).toBe(true)
    expect(new Set(partitions.map(partition => partition?.id)).size).toBe(partitions.length)
  })
})
