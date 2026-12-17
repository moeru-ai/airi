import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { createContext, defineInvoke } from '@moeru/eventa'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { electronAppGetLegacyArtistryConfig, electronAppReloadWindows } from '../../../shared/eventa'
import { createAppService } from './app'

const { getAllWindowsMock, getPathMock, quitMock } = vi.hoisted(() => ({
  getAllWindowsMock: vi.fn(),
  getPathMock: vi.fn(),
  quitMock: vi.fn(),
}))

vi.mock('electron', () => ({
  app: {
    commandLine: { getSwitchValue: () => '' },
    getPath: getPathMock,
    quit: quitMock,
  },
  BrowserWindow: {
    getAllWindows: getAllWindowsMock,
  },
  ipcMain: {},
  shell: {
    openPath: vi.fn().mockResolvedValue(''),
  },
}))

vi.mock('@ergosphere-it/electron/main', () => ({
  activeBundle: { version: '0.0.0-test' },
}))

describe('electron app service', () => {
  let tempUserData: string

  beforeEach(async () => {
    tempUserData = await mkdtemp(join(tmpdir(), 'airi-app-service-'))
    getPathMock.mockReturnValue(tempUserData)
    getAllWindowsMock.mockReset()
  })

  afterEach(async () => {
    await rm(tempUserData, { recursive: true, force: true })
  })

  it('reloads all live browser windows and skips destroyed windows', async () => {
    const liveReloadA = vi.fn()
    const liveReloadB = vi.fn()
    const destroyedReload = vi.fn()

    getAllWindowsMock.mockReturnValue([
      { isDestroyed: () => false, webContents: { reload: liveReloadA } },
      { isDestroyed: () => true, webContents: { reload: destroyedReload } },
      { isDestroyed: () => false, webContents: { reload: liveReloadB } },
    ])

    const context = createContext()
    createAppService({ context: context as any, window: {} as any })

    await defineInvoke(context, electronAppReloadWindows)()

    expect(liveReloadA).toHaveBeenCalledTimes(1)
    expect(liveReloadB).toHaveBeenCalledTimes(1)
    expect(destroyedReload).not.toHaveBeenCalled()
  })

  it('reads legacy artistry options.json when present and returns null otherwise', async () => {
    const context = createContext()
    createAppService({ context: context as any, window: {} as any })

    const invokeRead = defineInvoke(context, electronAppGetLegacyArtistryConfig)
    expect(await invokeRead()).toBeNull()

    await mkdir(join(tempUserData, 'artistry'), { recursive: true })
    await writeFile(
      join(tempUserData, 'artistry', 'options.json'),
      JSON.stringify({ artistryProvider: 'nanobanana', artistryGlobals: { nanobanana: { apiKey: 'k' } } }),
      'utf-8',
    )

    expect(await invokeRead()).toEqual({
      artistryProvider: 'nanobanana',
      artistryGlobals: { nanobanana: { apiKey: 'k' } },
    })
  })
})
