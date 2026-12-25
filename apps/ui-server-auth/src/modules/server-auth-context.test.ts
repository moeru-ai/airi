// @vitest-environment jsdom

import { SERVER_URL } from '@proj-airi/stage-ui/libs/server'
import { describe, expect, it } from 'vitest'

import { getServerAuthBootstrapContext, resolveStandaloneServerAuthContext, resolveSyncSetupUrl } from './server-auth-context'

describe('registration sync setup', () => {
  const registration = 'https://accounts.example.com/ui/sign-in'
  const web = 'https://web.example.com'

  it('opens the configured web app for standalone registration', () => {
    expect(resolveSyncSetupUrl(registration, SERVER_URL, web)).toBe(`${web}/auth/sync`)
  })

  it.each(['api/auth/callback', 'auth/callback'])('opens the configured origin without forwarding the %s query', (path) => {
    const url = new URL(registration)
    url.searchParams.set('redirect_uri', `${web}/${path}?state=example`)
    expect(resolveSyncSetupUrl(url.href, SERVER_URL, web)).toBe(`${web}/auth/sync`)
  })

  it.each([
    'redirect_uri=invalid',
    'redirect_uri=',
    'client_id=app',
    'bff=1',
    'redirect=/profile',
    'redirect_uri=https://web.example.com&redirect_uri=https://other.example.com',
  ])('rejects ambiguous or missing origins in %s', (query) => {
    expect(resolveSyncSetupUrl(`${registration}?${query}`, SERVER_URL, web)).toBeUndefined()
  })

  it('keeps the port of the configured local web app', () => {
    const local = 'http://localhost:5173'
    expect(resolveSyncSetupUrl(registration, SERVER_URL, local)).toBe(`${local}/auth/sync`)
    expect(resolveSyncSetupUrl(`${registration}?redirect_uri=http://localhost:5174/auth/callback`, SERVER_URL, local)).toBeUndefined()
  })
})

describe('ui-server-auth bootstrap context', () => {
  it('uses the trusted API server origin carried by standalone server redirects', () => {
    expect(resolveStandaloneServerAuthContext(
      'https://accounts.airi.build/ui/sign-in?api_server_url=https%3A%2F%2Fapi-dev.airi.build%2Fapi%2Fauth&client_id=airi-stage-web',
      'https://api.airi.build',
    )).toEqual({
      apiServerUrl: 'https://api-dev.airi.build',
      currentUrl: 'https://accounts.airi.build/ui/sign-in?api_server_url=https%3A%2F%2Fapi-dev.airi.build%2Fapi%2Fauth&client_id=airi-stage-web',
    })
  })

  it('uses the trusted new Go backend origin carried by standalone server redirects', () => {
    const currentUrl = 'https://auth.airi.build/ui/sign-in?api_server_url=https%3A%2F%2Fairi-server-next.up.railway.app&client_id=airi-stage-pocket'

    expect(resolveStandaloneServerAuthContext(
      currentUrl,
      'https://api.airi.build',
    )).toEqual({
      apiServerUrl: 'https://airi-server-next.up.railway.app',
      currentUrl,
    })
  })

  it('ignores untrusted API server origins from crafted standalone auth URLs', () => {
    expect(resolveStandaloneServerAuthContext(
      'https://accounts.airi.build/ui/sign-in?api_server_url=https%3A%2F%2Fevil.example&client_id=airi-stage-web',
      'https://api.airi.build',
    )).toBeNull()
  })

  it('allows localhost API origins for local development', () => {
    expect(resolveStandaloneServerAuthContext(
      'http://localhost:5173/ui/sign-in?api_server_url=http%3A%2F%2F127.0.0.1%3A3000',
      'https://api.airi.build',
    )?.apiServerUrl).toBe('http://127.0.0.1:3000')
  })

  it('normalizes known production API hosts to HTTPS when typed with HTTP', () => {
    expect(resolveStandaloneServerAuthContext(
      'https://accounts.airi.build/ui/sign-in?api_server_url=http%3A%2F%2Fapi.airi.build',
      'http://localhost:3000',
    )?.apiServerUrl).toBe('https://api.airi.build')
  })

  it('falls back to the standalone query context when the static placeholder script is still present', () => {
    document.body.innerHTML = '<script id="airi-server-auth-context" type="application/json">__AIRI_SERVER_AUTH_CONTEXT__</script>'
    window.history.replaceState(
      null,
      '',
      '/ui/sign-in?api_server_url=https%3A%2F%2Fapi-dev.airi.build',
    )

    expect(getServerAuthBootstrapContext()?.apiServerUrl).toBe('https://api-dev.airi.build')
  })
})
