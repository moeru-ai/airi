import type { ElectronMainContextExtensions, ElectronMainEmitOptions } from '@moeru/eventa/adapters/electron/main'
import type { BrowserWindow, IpcMainEvent } from 'electron'

import type { ElectronAuthTokens } from '../../../shared/eventa'

import { EventEmitter } from 'node:events'
import { setImmediate } from 'node:timers/promises'

import { createContext, defineInvoke } from '@moeru/eventa'
import { shell } from 'electron'
import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  electronAuthCallbackError,
  electronAuthGetStatus,
  electronAuthLogout,
  electronAuthStartLogin,
  electronAuthStatus,
} from '../../../shared/eventa'
import { createAuthService } from './auth'

vi.mock('electron', () => ({ shell: { openExternal: vi.fn().mockResolvedValue(undefined) } }))

describe('electron login request ownership', () => {
  const cleanups: Array<() => Promise<void>> = []
  const networkFetch = globalThis.fetch

  afterEach(async () => {
    for (const cleanup of cleanups.splice(0))
      await cleanup()
    vi.restoreAllMocks()
    vi.mocked(shell.openExternal).mockReset().mockResolvedValue(undefined)
  })

  function windowLogin(
    id: number,
    completeSignIn: (tokens: ElectronAuthTokens, clientId?: string) => Promise<boolean> = async () => true,
  ) {
    const context = createContext<ElectronMainContextExtensions, ElectronMainEmitOptions>()
    const window = Object.assign(new EventEmitter(), { webContents: { id }, isDestroyed: () => false }) as BrowserWindow
    const completeSignInSpy = vi.fn(completeSignIn)
    createAuthService({ context, window, authManager: { completeSignIn: completeSignInSpy } })
    const options = { raw: { ipcMainEvent: { sender: { id } } as IpcMainEvent, event: undefined } }
    const start = defineInvoke(context, electronAuthStartLogin)
    const logout = defineInvoke(context, electronAuthLogout)
    const getStatus = defineInvoke(context, electronAuthGetStatus)
    const statuses: string[] = []
    context.on(electronAuthStatus, (event) => {
      if (event.body)
        statuses.push(event.body.state)
    })
    const failed = vi.fn()
    context.on(electronAuthCallbackError, failed)
    cleanups.push(async () => {
      await logout(undefined, options)
    })
    return {
      start: () => start(undefined, options),
      logout: () => logout(undefined, options),
      getStatus: () => getStatus(undefined, options),
      completeSignIn: completeSignInSpy,
      statuses,
      failed,
      window,
    }
  }

  async function callback(index: number) {
    const authorization = new URL(vi.mocked(shell.openExternal).mock.calls[index]![0])
    const [port, state] = authorization.searchParams.get('state')!.split(':')
    const response = await networkFetch(`http://127.0.0.1:${port}/callback?code=test-code&state=${state}`)
    expect(response.ok).toBe(true)
  }

  it('discards a token exchange after another window starts a new login', async () => {
    const exchange = Promise.withResolvers<Response>()
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockReturnValue(exchange.promise)
    const first = windowLogin(1)
    const second = windowLogin(2)
    await first.start()
    await callback(0)
    expect(fetchMock).toHaveBeenCalledTimes(1)
    await second.start()
    exchange.resolve(Response.json({ access_token: 'discarded', expires_in: 3600 }))
    await setImmediate()
    expect(first.completeSignIn).not.toHaveBeenCalled()
    await second.logout()
    const url = new URL(vi.mocked(shell.openExternal).mock.calls[1]![0])
    const port = url.searchParams.get('state')!.split(':')[0]
    await vi.waitFor(async () => {
      await expect(networkFetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow()
    })
  })

  it('confirms only the new login result after replacement', async () => {
    const first = windowLogin(5)
    const second = windowLogin(6)
    await first.start()
    await second.start()
    first.window.emit('closed')
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ access_token: 'current', expires_in: 3600 }))
    await callback(1)
    await vi.waitFor(() => expect(second.completeSignIn).toHaveBeenCalledTimes(1))
    expect(first.completeSignIn).not.toHaveBeenCalled()
    expect(second.completeSignIn.mock.calls[0]![0].accessToken).toBe('current')
    expect((await second.getStatus())?.state).toBe('success')
  })

  it('keeps confirmation open until main-process session verification settles', async () => {
    const confirmDeferred = Promise.withResolvers<boolean>()
    const login = windowLogin(10, () => confirmDeferred.promise)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ access_token: 'current', expires_in: 3600 }))
    await login.start()
    await callback(0)
    await vi.waitFor(() => expect(login.completeSignIn).toHaveBeenCalledTimes(1))
    expect((await login.getStatus())?.state).toBe('confirming')
    confirmDeferred.resolve(true)
    await vi.waitFor(async () => expect((await login.getStatus())?.state).toBe('success'))
  })

  it('reports confirmation failure through status and callback error once', async () => {
    const login = windowLogin(13, async () => false)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ access_token: 'unconfirmed', expires_in: 3600 }))
    await login.start()
    await callback(0)
    await vi.waitFor(async () => expect((await login.getStatus())?.state).toBe('error'))
    expect((await login.getStatus())?.error).toBe('Sign-in could not be confirmed')
    expect(login.failed).toHaveBeenCalledTimes(1)
    expect(login.failed.mock.calls[0]![0]).toMatchObject({
      body: { error: 'Sign-in could not be confirmed' },
    })
  })

  it('ignores late confirmation from a replaced login', async () => {
    const confirmDeferred = Promise.withResolvers<boolean>()
    const first = windowLogin(11, () => confirmDeferred.promise)
    const second = windowLogin(12)
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(Response.json({ access_token: 'current', expires_in: 3600 }))
    await first.start()
    await callback(0)
    await vi.waitFor(() => expect(first.completeSignIn).toHaveBeenCalledTimes(1))
    await second.start()
    confirmDeferred.resolve(true)
    await setImmediate()
    expect((await second.getStatus())?.state).toBe('waiting')
  })

  it('reports browser launch failure once and closes its callback server', async () => {
    vi.mocked(shell.openExternal).mockRejectedValueOnce(new Error('browser unavailable'))
    const login = windowLogin(9)
    await login.start()
    await setImmediate()
    expect(login.failed).toHaveBeenCalledTimes(1)
    expect(login.completeSignIn).not.toHaveBeenCalled()
    const url = new URL(vi.mocked(shell.openExternal).mock.calls[0]![0])
    const port = url.searchParams.get('state')!.split(':')[0]
    await vi.waitFor(async () => {
      await expect(networkFetch(`http://127.0.0.1:${port}/callback`)).rejects.toThrow()
    })
  })

  it('keeps only the latest attempt during concurrent startup', async () => {
    const first = windowLogin(7)
    const second = windowLogin(8)
    await Promise.all([first.start(), second.start()])
    expect(shell.openExternal).toHaveBeenCalledTimes(1)
  })

  it('discards a token exchange after logout', async () => {
    const exchange = Promise.withResolvers<Response>()
    vi.spyOn(globalThis, 'fetch').mockReturnValue(exchange.promise)
    const login = windowLogin(3)
    await login.start()
    await callback(0)
    await login.logout()
    exchange.resolve(Response.json({ access_token: 'discarded', expires_in: 3600 }))
    await setImmediate()
    expect(login.completeSignIn).not.toHaveBeenCalled()
  })

  it('discards a token exchange after its window closes', async () => {
    const exchange = Promise.withResolvers<Response>()
    vi.spyOn(globalThis, 'fetch').mockReturnValue(exchange.promise)
    const login = windowLogin(4)
    await login.start()
    await callback(0)
    login.window.emit('closed')
    exchange.resolve(Response.json({ access_token: 'discarded', expires_in: 3600 }))
    await setImmediate()
    expect(login.completeSignIn).not.toHaveBeenCalled()
  })
})
