import {
  defineDeviceSetting,
  defineProfileSetting,
  deleteProfileDatabase,
  deviceDatabase,
  generateProfileId,
  profileDatabase,
  resetClientStorageForTesting,
  SettingsRuntime,
} from '@proj-airi/stage-shared/storage'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// Each runtime stands for one window. They share the databases of the page, as two windows of one origin do.
const COLOR_SETTING = defineProfileSetting('sync-test', 'color', { syncGroup: 'preferences' })
const FPS_SETTING = defineDeviceSetting('sync-test', 'fps')

/** Waits until both windows have committed their writes and read every change that the other window reported. */
async function settle(...windows: SettingsRuntime[]): Promise<void> {
  for (let round = 0; round < 3; round++)
    await Promise.all(windows.map(window => window.settled()))
}

async function storedColor(profileId: string): Promise<unknown> {
  return (await profileDatabase(profileId).settings.get(COLOR_SETTING))?.value
}

describe('settings across windows', () => {
  let profileId: string
  let windowA: SettingsRuntime
  let windowB: SettingsRuntime

  beforeEach(async () => {
    await resetClientStorageForTesting({ bootstrap: false })
    profileId = generateProfileId()
    windowA = new SettingsRuntime()
    windowB = new SettingsRuntime()
  })

  afterEach(async () => {
    vi.useRealTimers()
    await Promise.all([windowA.flush(), windowB.flush()])
    windowA.reset()
    windowB.reset()
    await deleteProfileDatabase(profileId)
    await resetClientStorageForTesting({ bootstrap: false })
  })

  // ROOT CAUSE:
  //
  // A window applied the broadcast of another window without comparing `updatedAt`, and each window wrote its own
  // record to IndexedDB without reading the stored one. Two windows that wrote one setting at once each showed the
  // value of the other window, and the database held whichever write committed last.
  //
  // Each write now reads the stored version in its transaction and keeps the newer one, and each window merges the
  // stored versions by `updatedAt`. A tie goes to the same version in every window.
  it('converges every window and the database when two windows write one setting in the same millisecond', async () => {
    await Promise.all([windowA.hydrate(profileId), windowB.hydrate(profileId)])

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000_000)
    windowA.setProfileValue(COLOR_SETTING, 'red')
    windowB.setProfileValue(COLOR_SETTING, 'blue')
    vi.useRealTimers()
    await settle(windowA, windowB)

    const stored = await storedColor(profileId)
    expect(stored).toBe('red')
    expect(windowA.getProfileValue(COLOR_SETTING)).toBe(stored)
    expect(windowB.getProfileValue(COLOR_SETTING)).toBe(stored)
  })

  it('keeps the newer setting when an older write of another window commits after it', async () => {
    await Promise.all([windowA.hydrate(profileId), windowB.hydrate(profileId)])

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(2_000_000)
    windowA.setProfileValue(COLOR_SETTING, 'newer')
    await windowA.flush()
    // Window A closes, so no other window holds the newer value in memory. Window B has not read the change yet:
    // its write is older and commits after the newer one.
    windowA.reset()
    vi.setSystemTime(1_000_000)
    windowB.setProfileValue(COLOR_SETTING, 'older')
    vi.useRealTimers()
    await settle(windowB)

    expect(await storedColor(profileId)).toBe('newer')
    expect(windowB.getProfileValue(COLOR_SETTING)).toBe('newer')
  })

  it('never shows an older setting of another window after a newer local write', async () => {
    await Promise.all([windowA.hydrate(profileId), windowB.hydrate(profileId)])
    const seen: unknown[] = []
    windowB.subscribe('profile', COLOR_SETTING, value => seen.push(value))

    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(1_000_000)
    windowA.setProfileValue(COLOR_SETTING, 'older')
    await windowA.flush()
    // Window B reads the change of window A now. It writes a newer value before that read returns.
    vi.setSystemTime(2_000_000)
    windowB.setProfileValue(COLOR_SETTING, 'newer')
    vi.useRealTimers()
    await settle(windowA, windowB)

    expect(seen).toEqual(['newer'])
    expect(windowA.getProfileValue(COLOR_SETTING)).toBe('newer')
    expect(await storedColor(profileId)).toBe('newer')
  })

  it('shows a write of one window in the other window, also for device settings and deletions', async () => {
    await Promise.all([windowA.hydrate(profileId), windowB.hydrate(profileId)])

    const seen: unknown[] = []
    windowB.subscribe('profile', COLOR_SETTING, value => seen.push(value))
    windowA.setProfileValue(COLOR_SETTING, 'green')
    windowA.setDeviceValue(FPS_SETTING, 30)
    await settle(windowA, windowB)
    expect(windowB.getProfileValue(COLOR_SETTING)).toBe('green')
    expect(windowB.getDeviceValue(FPS_SETTING)).toBe(30)
    expect(seen).toEqual(['green'])

    windowA.softDeleteProfile(COLOR_SETTING)
    windowA.deleteDevice(FPS_SETTING)
    await settle(windowA, windowB)
    expect(windowB.getProfileValue(COLOR_SETTING)).toBeUndefined()
    expect(windowB.getDeviceValue(FPS_SETTING)).toBeUndefined()
    expect(await deviceDatabase().device_settings.get(FPS_SETTING)).toBeUndefined()
  })

  // ROOT CAUSE:
  //
  // A starting window listened to broadcasts, read every stored row, and then replaced its cache with the rows. A
  // change that another window broadcast during the read reached the cache first, and the older rows then replaced it.
  //
  // A starting window now applies its read and the later changes in the order that IndexedDB committed them, and it
  // merges each one by `updatedAt`.
  it('shows the newest setting in a window that starts while another window writes', async () => {
    await windowA.hydrate(profileId)
    windowA.setProfileValue(COLOR_SETTING, 'before')
    await windowA.flush()

    // The write lands at different points of the start: before the read, during it, and after it.
    for (const [round, pauses] of [0, 1, 2, 4, 8, 16].entries()) {
      const value = `during-${round}`
      const starting = windowB.hydrate(profileId)
      for (let pause = 0; pause < pauses; pause++)
        await Promise.resolve()
      windowA.setProfileValue(COLOR_SETTING, value)
      await starting
      await settle(windowA, windowB)

      expect(await storedColor(profileId)).toBe(value)
      expect(windowB.getProfileValue(COLOR_SETTING)).toBe(value)
      windowB.reset()
    }
  })

  // The write of a setting waits for the end of the task, and IndexedDB cannot commit synchronously. A page that
  // closes in that moment lost the change.
  it('writes a queued setting synchronously when the page is hidden, so a close right after keeps it', async () => {
    await windowA.hydrate(profileId)

    const originalPut = IDBObjectStore.prototype.put
    const placed: unknown[] = []
    IDBObjectStore.prototype.put = function (this: IDBObjectStore, ...args: Parameters<IDBObjectStore['put']>) {
      if (this.name === 'settings')
        placed.push(args[0])
      return originalPut.apply(this, args)
    }
    try {
      windowA.setProfileValue(COLOR_SETTING, 'last-change')
      globalThis.dispatchEvent(new PageTransitionEvent('pagehide', { persisted: false }))
      // The put is placed before the handler returns, not at the end of the task.
      expect(placed).toEqual([expect.objectContaining({ key: COLOR_SETTING, value: 'last-change' })])
    }
    finally {
      IDBObjectStore.prototype.put = originalPut
    }
    // The page is gone: its queued write never starts.
    windowA.reset()

    const nextStart = new SettingsRuntime()
    await nextStart.hydrate(profileId)
    expect(nextStart.getProfileValue(COLOR_SETTING)).toBe('last-change')
    nextStart.reset()
  })
})
