import type { Ref } from 'vue'

import type { SteamOAuthStartArgs, SteamOAuthStartResult } from '../libs/steam-auth-client'

import { computed, onMounted, onScopeDispose, shallowRef, watch } from 'vue'

/**
 * Auth error codes that a new sign-in fixes. The user cannot fix them in place.
 *
 * - `SESSION_REQUIRED`: the auth server rejects a link because the JWT has no
 *   active original session. Source: server/apps/auth/src/plugins/oidc-jwt-bearer.ts.
 * - `SESSION_NOT_FRESH`: Better Auth rejects an unlink from a session that is
 *   not fresh. A request-only JWT identity is never fresh.
 */
const REAUTHENTICATE_ERROR_CODES: ReadonlySet<string> = new Set(['SESSION_REQUIRED', 'SESSION_NOT_FRESH'])

/**
 * Error shape that better-auth's client returns. `code` is the server error code.
 */
export interface LinkedAccountsClientError {
  code?: string
  message?: string
  status?: number
}

/**
 * Provider key for the linked-account actions. OAuth2 providers go through
 * better-auth's `/link-social`; Steam is OpenID 2.0 and is routed to the
 * Steam client plugin's dedicated `linkSteam` method instead.
 */
export type LinkedProviderId = 'google' | 'github' | (string & {})

/**
 * Trimmed view of the row better-auth returns from `/list-accounts`.
 *
 * `createdAt` is always an ISO string here even though the upstream client
 * may hand back `Date` — the composable normalises so consumers don't have
 * to handle both shapes.
 */
export interface LinkedAccountRow {
  id: string
  accountId: string
  providerId: string
  createdAt: string
  scopes: string[]
}

/**
 * Minimum surface of better-auth's typed client the composable needs.
 * Structural so cookie-credentialed (ui-server-auth) and Bearer-only
 * (stage-web) clients both fit.
 */
export interface LinkedAccountsClient {
  listAccounts: () => Promise<{
    data: Array<{
      id: string
      accountId: string
      providerId: string
      createdAt: Date | string
      scopes?: string[]
    }> | null
    error: LinkedAccountsClientError | null
  }>
  unlinkAccount: (args: { accountId: string }) => Promise<{
    data: unknown
    error: LinkedAccountsClientError | null
  }>
  linkSocial: (args: { provider: string, callbackURL: string, errorCallbackURL?: string }) => Promise<{
    data: { url?: string, redirect?: boolean, status?: boolean } | null
    error: LinkedAccountsClientError | null
  }>
  /**
   * Starts linking the current user to a Steam account.
   *
   * Steam's web login is OpenID 2.0, not OAuth2, so better-auth's
   * `/link-social` can never resolve it as a `socialProviders` entry. The
   * server steam plugin exposes `/link/steam` instead, and `steamClient()`
   * surfaces that endpoint as this typed method — callers pass the raw
   * client rather than wrapping `linkSocial`.
   */
  linkSteam: (args: SteamOAuthStartArgs) => Promise<{
    data: SteamOAuthStartResult | null
    error: LinkedAccountsClientError | null
  }>
}

/**
 * Already-translated strings the composable surfaces back to the UI;
 * keeps i18n implementation out of stage-ui.
 */
export interface LinkedAccountsMessages {
  listFailed: string
  unlinkFailed: string
  linkFailed: string
  /** Shown when the user tries to unlink the only sign-in method they have. */
  lastAccount: string
  unlinked: (provider: string) => string
  linkStarted: (provider: string) => string
  /**
   * Shown when the server needs a new sign-in before a link or unlink.
   * The consumer also shows its sign-in action when `needsLogin` is `true`.
   * Without this message, the composable shows the error from `describeError`.
   */
  reauthenticate?: string
}

export interface UseLinkedAccountsArgs {
  client: LinkedAccountsClient
  /** Drives auto-refresh on sign-in and clear on sign-out. */
  isAuthenticated: Ref<boolean>
  messages: LinkedAccountsMessages
  /** Caller-supplied error stringifier (e.g. `errorMessageFrom`). */
  describeError: (error: unknown) => string
  /**
   * OAuth post-consent return URL.
   * @default `() => window.location.href` — survives both web-history
   *          and hash-history routers without further configuration.
   */
  buildCallbackURL?: () => string
  /**
   * Analytics hook — fires exactly once per successful unlink, after the
   * server confirmed the removal. Success is only knowable inside this
   * composable (errors are swallowed into the `error` ref for the UI), so
   * callers that need to observe it must hook here instead of inspecting
   * refs after `unlink()` resolves.
   */
  onUnlinked?: (providerId: string) => void
  /**
   * Analytics hook — fires right before the OAuth consent redirect
   * navigates away (or after a synchronous link succeeded). Link
   * completion happens on the provider's site and is not observable
   * from this page; treat this as "link attempt handed off".
   */
  onLinkStarted?: (providerId: string) => void
}

/**
 * Runs `onReturn` when the window becomes active again, and returns a stop
 * function.
 *
 * Electron blocks renderer navigation and opens the URL in the system
 * browser instead, so the document survives the handoff and only the window
 * state reports that the user came back. A browser unloads the document
 * during the redirect, and the listeners die with it.
 */
function onWindowReturn(onReturn: () => void): () => void {
  function stop() {
    window.removeEventListener('focus', handleReturn)
    document.removeEventListener('visibilitychange', handleVisible)
  }

  function handleReturn() {
    stop()
    onReturn()
  }

  function handleVisible() {
    if (document.visibilityState === 'visible')
      handleReturn()
  }

  window.addEventListener('focus', handleReturn)
  document.addEventListener('visibilitychange', handleVisible)

  return stop
}

/**
 * Shared state + handlers for the "Connected accounts" section.
 * Two consumers (ui-server-auth profile, stage-web settings/account)
 * share all the logic but render the section differently, so this stops
 * at a composable rather than a shared component.
 */
export function useLinkedAccounts(args: UseLinkedAccountsArgs) {
  const linkedAccounts = shallowRef<LinkedAccountRow[]>([])
  const loading = shallowRef(true)
  /**
   * `true` after the first successful `listAccounts`. Survives transient
   * fetch errors so a momentary 5xx doesn't flip `hasCredentialAccount`
   * to false and mis-route credentialed users into the email-set-password
   * branch. Resets only on sign-out.
   * Source: PR #1753 review (chatgpt-codex-connector P2).
   */
  const loaded = shallowRef(false)
  const error = shallowRef<string | null>(null)
  const message = shallowRef<string | null>(null)
  /** Provider id currently being linked / unlinked. `null` when idle. */
  const inFlight = shallowRef<string | null>(null)
  /**
   * `true` after a link or unlink failed with a code in
   * {@link REAUTHENTICATE_ERROR_CODES}. The next link or unlink resets it.
   */
  const needsLogin = shallowRef(false)

  /**
   * Returns the text for a failed link or unlink. A failure that only a new
   * sign-in fixes shows `reauthenticate` instead of the server message.
   */
  function describeActionError(err: unknown, fallback: string): string {
    if (needsLogin.value && args.messages.reauthenticate)
      return args.messages.reauthenticate
    return args.describeError(err) || fallback
  }

  const accountsByProvider = computed(() => {
    const map = new Map<string, LinkedAccountRow>()
    for (const account of linkedAccounts.value)
      map.set(account.providerId, account)
    return map
  })

  const hasCredentialAccount = computed(() => accountsByProvider.value.has('credential'))
  const socialLinkedCount = computed(
    () => linkedAccounts.value.filter(a => a.providerId !== 'credential').length,
  )

  /**
   * Client-side mirror of better-auth's `FAILED_TO_UNLINK_LAST_ACCOUNT`
   * guard so we can surface a user-friendly message before round-tripping.
   */
  function isLastSignInMethod(providerId: string): boolean {
    if (providerId === 'credential')
      return socialLinkedCount.value === 0
    return !hasCredentialAccount.value && socialLinkedCount.value <= 1
  }

  async function refresh() {
    loading.value = true
    error.value = null
    try {
      const { data, error: apiError } = await args.client.listAccounts()
      if (apiError)
        throw new Error(apiError.message ?? 'listAccounts failed')
      // better-auth 1.6.6 widens listAccounts elements to `any`; consume
      // the row directly rather than dressing `any` up with a fake shape.
      // Field layout: node_modules/better-auth/dist/api/routes/account.mjs L20-50.
      linkedAccounts.value = (data ?? []).map(account => ({
        id: account.id,
        accountId: account.accountId,
        providerId: account.providerId,
        createdAt: account.createdAt instanceof Date
          ? account.createdAt.toISOString()
          : account.createdAt,
        scopes: account.scopes ?? [],
      }))
      loaded.value = true
    }
    catch (err) {
      // Keep prior `linkedAccounts` on error so a transient 5xx doesn't
      // flip `hasCredentialAccount` and mis-route the password UI.
      // Source: PR #1753 review (chatgpt-codex-connector P2).
      error.value = args.describeError(err) || args.messages.listFailed
    }
    finally {
      loading.value = false
    }
  }

  async function unlink(providerId: string, providerName: string) {
    if (inFlight.value)
      return

    if (isLastSignInMethod(providerId)) {
      error.value = args.messages.lastAccount
      message.value = null
      return
    }

    const linkedAccount = accountsByProvider.value.get(providerId)
    if (!linkedAccount) {
      error.value = args.messages.unlinkFailed
      message.value = null
      return
    }

    inFlight.value = providerId
    error.value = null
    message.value = null
    needsLogin.value = false

    try {
      const { error: apiError } = await args.client.unlinkAccount({ accountId: linkedAccount.id })
      if (apiError) {
        needsLogin.value = REAUTHENTICATE_ERROR_CODES.has(apiError.code ?? '')
        throw new Error(apiError.message ?? 'unlinkAccount failed')
      }
      message.value = args.messages.unlinked(providerName)
      args.onUnlinked?.(providerId)
      await refresh()
    }
    catch (err) {
      error.value = describeActionError(err, args.messages.unlinkFailed)
    }
    finally {
      inFlight.value = null
    }
  }

  /**
   * Removes the return listener of the pending handoff, when one exists.
   */
  let stopReturnListener: (() => void) | undefined

  /**
   * Reloads the rows when the user comes back from the provider's site.
   *
   * The consent step happens outside this document, so the row keeps its
   * pre-link value until the server list is read again. A browser unloads
   * the document during the redirect, and the listeners die with it.
   */
  function resyncOnWindowReturn() {
    stopReturnListener?.()
    stopReturnListener = onWindowReturn(() => {
      stopReturnListener = undefined
      void refresh()
    })
  }

  onScopeDispose(() => {
    stopReturnListener?.()
    stopReturnListener = undefined
  })

  async function link(providerId: LinkedProviderId, providerName: string) {
    if (inFlight.value)
      return

    inFlight.value = providerId
    error.value = null
    message.value = args.messages.linkStarted(providerName)
    needsLogin.value = false

    try {
      const callbackURL = args.buildCallbackURL ? args.buildCallbackURL() : window.location.href
      // Steam is OpenID 2.0, not OAuth2 — the server steam plugin exposes a
      // dedicated `/link/steam` endpoint, surfaced as `linkSteam` by the
      // client plugin. Every other provider uses `/link-social`.
      const result = providerId === 'steam'
        ? await args.client.linkSteam({ callbackURL, errorCallbackURL: callbackURL })
        : await args.client.linkSocial({ provider: providerId, callbackURL, errorCallbackURL: callbackURL })
      const { data, error: apiError } = result
      if (apiError) {
        needsLogin.value = REAUTHENTICATE_ERROR_CODES.has(apiError.code ?? '')
        throw new Error(apiError.message ?? 'link failed')
      }
      args.onLinkStarted?.(providerId)
      if (data?.url) {
        // Register the return listener before the redirect. Electron blocks
        // the redirect and opens the URL in the system browser instead, so
        // this listener is the only signal that the user came back.
        resyncOnWindowReturn()
        window.location.assign(data.url)
        return
      }
      // No URL came back (e.g. provider returned success synchronously) —
      // refresh so the new row shows up without a navigation.
      await refresh()
    }
    catch (err) {
      error.value = describeActionError(err, args.messages.linkFailed)
      message.value = null
    }
    finally {
      // Every path must leave the row usable. A browser unloads the document
      // during the redirect, so this write only matters in runtimes that
      // block the redirect.
      inFlight.value = null
    }
  }

  // Auto-refresh: load on mount when already authed; react to sign-in /
  // sign-out so the list never shows stale rows.
  onMounted(() => {
    if (args.isAuthenticated.value)
      refresh()
  })

  watch(args.isAuthenticated, (next) => {
    if (next) {
      refresh()
    }
    else {
      // Don't leak previous user's accounts into the next session.
      linkedAccounts.value = []
      loaded.value = false
      needsLogin.value = false
    }
  })

  return {
    linkedAccounts,
    loading,
    loaded,
    error,
    message,
    inFlight,
    needsLogin,
    accountsByProvider,
    hasCredentialAccount,
    socialLinkedCount,
    isLastSignInMethod,
    refresh,
    unlink,
    link,
  }
}
