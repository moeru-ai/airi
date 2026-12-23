import type { LinkedAccountsClient } from './use-linked-accounts'

import { describe, expect, it, vi } from 'vitest'
import { createSSRApp, ref } from 'vue'
import { renderToString } from 'vue/server-renderer'

import { useLinkedAccounts } from './use-linked-accounts'

function fakeLinkedAccountsClient(overrides: Partial<LinkedAccountsClient> = {}): LinkedAccountsClient {
  return {
    listAccounts: vi.fn(async () => ({ data: [], error: null })),
    unlinkAccount: vi.fn(async () => ({ data: null, error: null })),
    linkSocial: vi.fn(async () => ({ data: null, error: null })),
    linkSteam: vi.fn(async () => ({ data: null, error: null })),
    ...overrides,
  }
}

describe('useLinkedAccounts', () => {
  it('passes the profile page URL as the OAuth link error callback URL', async () => {
    const linkSocial = vi.fn(async () => ({
      data: { status: true, redirect: false },
      error: null,
    }))

    const holder: {
      linkedAccounts?: ReturnType<typeof useLinkedAccounts>
    } = {}
    const app = createSSRApp({
      setup() {
        holder.linkedAccounts = useLinkedAccounts({
          client: {
            listAccounts: vi.fn(async () => ({ data: [], error: null })),
            unlinkAccount: vi.fn(async () => ({ data: null, error: null })),
            linkSocial,
            linkSteam: vi.fn(async () => ({ data: null, error: null })),
          },
          isAuthenticated: ref(false),
          describeError: () => '',
          buildCallbackURL: () => 'https://accounts.airi.build/ui/profile',
          messages: {
            listFailed: 'list failed',
            unlinkFailed: 'unlink failed',
            linkFailed: 'link failed',
            lastAccount: 'last account',
            unlinked: provider => `${provider} unlinked`,
            linkStarted: provider => `${provider} link started`,
          },
        })

        return () => null
      },
    })

    await renderToString(app)

    if (!holder.linkedAccounts)
      throw new Error('Expected linked accounts composable to initialize')

    await holder.linkedAccounts.link('github', 'GitHub')

    expect(linkSocial).toHaveBeenCalledWith({
      provider: 'github',
      callbackURL: 'https://accounts.airi.build/ui/profile',
      errorCallbackURL: 'https://accounts.airi.build/ui/profile',
    })
  })

  it('fires analytics hooks on unlink success and link handoff, but not on failure', async () => {
    const onUnlinked = vi.fn()
    const onLinkStarted = vi.fn()
    const unlinkAccount = vi.fn(async (): Promise<{ data: unknown, error: { message?: string } | null }> => ({ data: null, error: null }))
    const linkSocial = vi.fn(async (): Promise<{ data: { url?: string, redirect?: boolean, status?: boolean } | null, error: { message?: string } | null }> => ({
      data: { status: true, redirect: false },
      error: null,
    }))

    const holder: {
      linkedAccounts?: ReturnType<typeof useLinkedAccounts>
    } = {}
    const app = createSSRApp({
      setup() {
        holder.linkedAccounts = useLinkedAccounts({
          client: {
            // Two rows so `isLastSignInMethod` doesn't veto the unlink.
            listAccounts: vi.fn(async () => ({
              data: [
                { id: '1', accountId: 'a-1', providerId: 'github', createdAt: '2026-01-01T00:00:00Z', scopes: [] },
                { id: '2', accountId: 'a-2', providerId: 'credential', createdAt: '2026-01-01T00:00:00Z', scopes: [] },
              ],
              error: null,
            })),
            unlinkAccount,
            linkSocial,
            linkSteam: vi.fn(async () => ({ data: null, error: null })),
          },
          isAuthenticated: ref(false),
          describeError: () => 'boom',
          buildCallbackURL: () => 'https://accounts.airi.build/ui/profile',
          messages: {
            listFailed: 'list failed',
            unlinkFailed: 'unlink failed',
            linkFailed: 'link failed',
            lastAccount: 'last account',
            unlinked: provider => `${provider} unlinked`,
            linkStarted: provider => `${provider} link started`,
          },
          onUnlinked,
          onLinkStarted,
        })

        return () => null
      },
    })

    await renderToString(app)

    if (!holder.linkedAccounts)
      throw new Error('Expected linked accounts composable to initialize')

    await holder.linkedAccounts.refresh()
    await holder.linkedAccounts.unlink('github', 'GitHub')
    expect(unlinkAccount).toHaveBeenCalledWith({ accountId: '1' })
    expect(onUnlinked).toHaveBeenCalledTimes(1)
    expect(onUnlinked).toHaveBeenCalledWith('github')

    await holder.linkedAccounts.link('google', 'Google')
    expect(onLinkStarted).toHaveBeenCalledTimes(1)
    expect(onLinkStarted).toHaveBeenCalledWith('google')

    // Failure paths must not fire the hooks — a failed unlink is not an
    // unlink, and a failed handoff never reached the provider.
    unlinkAccount.mockResolvedValueOnce({ data: null, error: { message: 'nope' } })
    await holder.linkedAccounts.unlink('github', 'GitHub')
    expect(onUnlinked).toHaveBeenCalledTimes(1)

    linkSocial.mockResolvedValueOnce({ data: null, error: { message: 'nope' } })
    await holder.linkedAccounts.link('google', 'Google')
    expect(onLinkStarted).toHaveBeenCalledTimes(1)
  })
})

describe('useLinkedAccounts link dispatch', () => {
  // Steam is OpenID 2.0, not OAuth2 — the composable must call the client's
  // dedicated `linkSteam` (backed by `/link/steam`) instead of `linkSocial`
  // (backed by `/link-social`, which only resolves OAuth2 providers).
  it('routes Steam links through linkSteam and other providers through linkSocial', async () => {
    const linkSocial = vi.fn(async () => ({
      data: { status: true, redirect: false },
      error: null,
    }))
    const linkSteam = vi.fn(async () => ({
      data: { status: true, redirect: false },
      error: null,
    }))

    const holder = await mountLinkedAccounts(fakeLinkedAccountsClient({ linkSocial, linkSteam }))
    await holder.link('steam', 'Steam')
    expect(linkSteam).toHaveBeenCalledTimes(1)
    expect(linkSteam).toHaveBeenCalledWith({
      callbackURL: 'https://accounts.airi.build/ui/profile',
      errorCallbackURL: 'https://accounts.airi.build/ui/profile',
    })
    expect(linkSocial).not.toHaveBeenCalled()

    await holder.link('google', 'Google')
    expect(linkSocial).toHaveBeenCalledTimes(1)
    expect(linkSocial).toHaveBeenCalledWith({
      provider: 'google',
      callbackURL: 'https://accounts.airi.build/ui/profile',
      errorCallbackURL: 'https://accounts.airi.build/ui/profile',
    })
    expect(linkSteam).toHaveBeenCalledTimes(1)
  })
})

describe('useLinkedAccounts pending state', () => {
  // Reported for stage-tamagotchi: the settings row keeps spinning after the
  // system browser completes the link.
  //
  // ROOT CAUSE:
  //
  // `link` cleared `inFlight` on failure only, so a successful link without a
  // redirect URL left the row busy for good. We fixed this by clearing
  // `inFlight` in a `finally`.
  it('clears the pending state when the provider links without a redirect', async () => {
    const holder = await mountLinkedAccounts(fakeLinkedAccountsClient())

    await holder.link('google', 'Google')

    expect(holder.inFlight.value).toBeNull()
  })

  it('clears the pending state when the server reports a link failure', async () => {
    const holder = await mountLinkedAccounts(fakeLinkedAccountsClient({
      linkSocial: vi.fn(async () => ({ data: null, error: { message: 'nope' } })),
    }))

    await holder.link('google', 'Google')

    expect(holder.error.value).toBe('link failed')
    expect(holder.inFlight.value).toBeNull()
  })
})

describe('useLinkedAccounts new sign-in prompt', () => {
  it.each(['google', 'steam'])('asks for a new sign-in when the %s link answers SESSION_REQUIRED', async (providerId) => {
    const rejected = vi.fn(async () => ({ data: null, error: { code: 'SESSION_REQUIRED', message: 'Sign in again', status: 403 } }))
    const holder = await mountLinkedAccounts(fakeLinkedAccountsClient({ linkSocial: rejected, linkSteam: rejected }))

    await holder.link(providerId, providerId)

    expect(rejected).toHaveBeenCalledTimes(1)
    expect(holder.needsLogin.value).toBe(true)
    expect(holder.error.value).toBe('sign in again')
    expect(holder.message.value).toBeNull()
  })

  it('asks for a new sign-in when unlink answers SESSION_NOT_FRESH', async () => {
    const holder = await mountLinkedAccounts(fakeLinkedAccountsClient({
      // Two rows so `isLastSignInMethod` does not stop the unlink.
      listAccounts: vi.fn(async () => ({
        data: [
          { id: '1', accountId: 'a-1', providerId: 'github', createdAt: '2026-01-01T00:00:00Z', scopes: [] },
          { id: '2', accountId: 'a-2', providerId: 'credential', createdAt: '2026-01-01T00:00:00Z', scopes: [] },
        ],
        error: null,
      })),
      unlinkAccount: vi.fn(async () => ({ data: null, error: { code: 'SESSION_NOT_FRESH', status: 403 } })),
    }))
    await holder.refresh()

    await holder.unlink('github', 'GitHub')

    expect(holder.needsLogin.value).toBe(true)
    expect(holder.error.value).toBe('sign in again')
  })

  it('clears the prompt when the next link fails for another reason', async () => {
    const linkSocial = vi.fn(async () => ({ data: null, error: { code: 'SESSION_REQUIRED', status: 403 } }))
    const holder = await mountLinkedAccounts(fakeLinkedAccountsClient({ linkSocial }))
    await holder.link('google', 'Google')
    linkSocial.mockResolvedValueOnce({ data: null, error: { code: 'PROVIDER_NOT_FOUND', status: 404 } })

    await holder.link('google', 'Google')

    expect(holder.needsLogin.value).toBe(false)
    expect(holder.error.value).toBe('link failed')
  })
})

async function mountLinkedAccounts(client: LinkedAccountsClient) {
  const holder: {
    linkedAccounts?: ReturnType<typeof useLinkedAccounts>
  } = {}
  const app = createSSRApp({
    setup() {
      holder.linkedAccounts = useLinkedAccounts({
        client,
        isAuthenticated: ref(false),
        describeError: () => '',
        buildCallbackURL: () => 'https://accounts.airi.build/ui/profile',
        messages: {
          listFailed: 'list failed',
          unlinkFailed: 'unlink failed',
          linkFailed: 'link failed',
          lastAccount: 'last account',
          unlinked: provider => `${provider} unlinked`,
          linkStarted: provider => `${provider} link started`,
          reauthenticate: 'sign in again',
        },
      })

      return () => null
    },
  })

  await renderToString(app)
  if (!holder.linkedAccounts)
    throw new Error('Expected linked accounts composable to initialize')
  return holder.linkedAccounts
}
