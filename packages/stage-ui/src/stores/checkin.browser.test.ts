import type { LeadershipMode, SyncedPiniaRuntime } from 'pinia-plugin-synced'

import { createPinia, disposePinia, setActivePinia } from 'pinia'
import { createSyncedPiniaPlugin } from 'pinia-plugin-synced'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick } from 'vue'

import { useAuthStore } from './auth'
import { currentUtcDay, useCheckInBadgeStore, useCheckInStore } from './checkin'

interface CloudCall {
  route: string
  authorization: string | null
}

type Reply = Response | Promise<Response>

describe('daily check-in store', () => {
  let pinia: ReturnType<typeof createPinia>
  let calls: CloudCall[]
  let routes: Record<string, (call: CloudCall) => Reply>
  let serverFlux: number
  const syncedContexts: Array<{ pinia: ReturnType<typeof createPinia>, runtime: SyncedPiniaRuntime }> = []

  function createSyncedContext(namespace: string, leadership: LeadershipMode) {
    const contextPinia = createPinia()
    const runtime = createSyncedPiniaPlugin({ callTimeout: 1000, leadership, namespace })
    contextPinia.use(runtime.plugin)
    createApp({}).use(contextPinia)
    syncedContexts.push({ pinia: contextPinia, runtime })
    return { pinia: contextPinia, runtime }
  }

  beforeEach(() => {
    localStorage.clear()
    calls = []
    serverFlux = 0
    routes = {}
    pinia = createPinia()
    setActivePinia(pinia)

    vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const request = input instanceof Request ? input : new Request(input)
      const url = new URL(request.url)
      if (url.pathname.includes('/flux'))
        return Promise.resolve(Response.json({ flux: serverFlux }))

      const call = {
        route: `${request.method} ${url.pathname}`,
        authorization: new Headers(init?.headers).get('Authorization') ?? request.headers.get('Authorization'),
      }
      calls.push(call)
      const handler = routes[call.route]
      return Promise.resolve(handler ? handler(call) : new Response(null, { status: 404 }))
    })
  })

  afterEach(() => {
    for (const context of syncedContexts.splice(0)) {
      context.runtime.dispose()
      disposePinia(context.pinia)
    }
    disposePinia(pinia)
    vi.useRealTimers()
    vi.restoreAllMocks()
    localStorage.clear()
  })

  async function signIn(id = 'user-1', targetPinia: ReturnType<typeof createPinia> = pinia) {
    const auth = useAuthStore(targetPinia)
    auth.token = `${id}-token`
    auth.user = { id, name: id, email: `${id}@example.test`, emailVerified: true, createdAt: new Date(), updatedAt: new Date() }
    auth.session = { id, userId: id, token: id, expiresAt: new Date(Date.now() + 3_600_000), createdAt: new Date(), updatedAt: new Date() }
    await nextTick()
  }

  it('claims once per UTC day, updates credits, shows +N and notice, and skips repeat calls', async () => {
    const day = currentUtcDay()
    routes['POST /v1/checkin/claim'] = () => {
      serverFlux = 5
      return Response.json({
        status: 'claimed',
        day,
        rewardFlux: '5',
        grantedFlux: '5',
        balance: '5',
        transactionId: 'tx-1',
        claimedAt: `${day}T08:00:00Z`,
        currentStreak: 3,
        longestStreak: 5,
        totalDays: 10,
        totalGrantedFlux: '50',
      })
    }

    const checkIn = useCheckInStore()
    const auth = useAuthStore()

    // Signed-out users send no request.
    await checkIn.claimBeforeOfficialChat()
    expect(calls).toHaveLength(0)

    await signIn('user-1')
    await checkIn.claimBeforeOfficialChat()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.route).toBe('POST /v1/checkin/claim')
    expect(calls[0]?.authorization).toBe('Bearer user-1-token')
    expect(auth.credits).toBe(5)
    expect(checkIn.fluxDeltaLabel).toBe('+5')
    expect(checkIn.noticeVisible).toBe(true)
    expect(checkIn.recentReward).toEqual({ amount: 5, day, currentStreak: 3 })

    // Subsequent messages on the same UTC day hit no network endpoint.
    await checkIn.claimBeforeOfficialChat()
    expect(calls).toHaveLength(1)

    // Dismissing or muting the chat bubble keeps the Flux +5 indicator visible.
    checkIn.dismissNotice()
    expect(checkIn.noticeVisible).toBe(false)
    expect(checkIn.fluxDeltaLabel).toBe('+5')

    checkIn.muteNotice()
    expect(checkIn.noticeMuted).toBe(true)
    expect(checkIn.fluxDeltaLabel).toBe('+5')

    checkIn.setNoticeMuted(false)
    expect(checkIn.noticeMuted).toBe(false)
  })

  it('does not block chat when Cloud fails and retries on the next send', async () => {
    const day = currentUtcDay()
    let attempt = 0
    routes['POST /v1/checkin/claim'] = () => {
      attempt += 1
      if (attempt === 1)
        return Promise.reject(new Error('Cloud offline'))
      serverFlux = 5
      return Response.json({
        status: 'claimed',
        day,
        rewardFlux: '5',
        grantedFlux: '5',
        balance: '5',
        transactionId: 'tx-2',
        claimedAt: `${day}T08:01:00Z`,
      })
    }

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const checkIn = useCheckInStore()
    await signIn('user-2')

    await expect(checkIn.claimBeforeOfficialChat()).resolves.toBeUndefined()
    expect(checkIn.recentReward).toBeNull()
    expect(warnSpy).toHaveBeenCalledOnce()

    await checkIn.claimBeforeOfficialChat()
    expect(attempt).toBe(2)
    expect(checkIn.fluxDeltaLabel).toBe('+5')
  })

  it('skips further same-day requests when disabled and resets when switching accounts', async () => {
    const day = currentUtcDay()
    routes['POST /v1/checkin/claim'] = () => Response.json({
      status: 'disabled',
      day,
      rewardFlux: '5',
      grantedFlux: '0',
      balance: '0',
    })

    const checkIn = useCheckInStore()
    await signIn('user-a')

    await checkIn.claimBeforeOfficialChat()
    await checkIn.claimBeforeOfficialChat()
    expect(calls).toHaveLength(1)

    // Switching accounts resets session state and allows a new check.
    routes['POST /v1/checkin/claim'] = () => {
      serverFlux = 5
      return Response.json({
        status: 'claimed',
        day,
        rewardFlux: '5',
        grantedFlux: '5',
        balance: '5',
        transactionId: 'tx-b',
      })
    }
    await signIn('user-b')
    await checkIn.claimBeforeOfficialChat()
    expect(calls).toHaveLength(2)
    expect(checkIn.fluxDeltaLabel).toBe('+5')
  })

  it('bounds the complete claim operation to 3 s and ignores late responses after timeout', async () => {
    vi.useFakeTimers()
    const day = currentUtcDay()
    let resolveFetch: ((response: Response) => void) | undefined
    routes['POST /v1/checkin/claim'] = () => new Promise<Response>((resolve) => {
      resolveFetch = resolve
    })

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const checkIn = useCheckInStore()
    const auth = useAuthStore()
    await signIn('user-timeout')

    const pending = checkIn.claimBeforeOfficialChat()
    await vi.advanceTimersByTimeAsync(3_000)
    await pending

    expect(warnSpy).toHaveBeenCalledOnce()
    expect(checkIn.fluxDeltaLabel).toBeNull()
    expect(auth.credits).toBe(0)

    // A late response resolving after the timeout must not mutate store state.
    resolveFetch?.(Response.json({
      status: 'claimed',
      day,
      rewardFlux: '5',
      grantedFlux: '5',
      balance: '5',
      transactionId: 'tx-late',
    }))
    await Promise.resolve()
    await nextTick()

    expect(checkIn.fluxDeltaLabel).toBeNull()
    expect(checkIn.noticeVisible).toBe(false)
    expect(auth.credits).toBe(0)
  })

  it('replicates the +N badge to sibling follower renderers via pinia-plugin-synced and isolates accounts', async () => {
    const namespace = `daily-checkin-badge:${crypto.randomUUID()}`
    const day = currentUtcDay()

    const leader = createSyncedContext(namespace, 'leader-only')
    await vi.waitFor(() => expect(leader.runtime.isLeader()).toBe(true))
    const follower = createSyncedContext(namespace, 'follower-only')

    await signIn('user-electron', leader.pinia)
    await signIn('user-electron', follower.pinia)

    const leaderBadge = useCheckInBadgeStore(leader.pinia)
    const followerCheckIn = useCheckInStore(follower.pinia)
    expect(followerCheckIn.fluxDeltaLabel).toBeNull()

    leaderBadge.publish({
      userId: 'user-electron',
      amount: 5,
      day,
      expiresAt: Date.now() + 8_000,
    })

    await vi.waitFor(() => expect(followerCheckIn.fluxDeltaLabel).toBe('+5'))

    // A badge published for another account must not appear for the active follower account.
    leaderBadge.publish({
      userId: 'other-user',
      amount: 5,
      day,
      expiresAt: Date.now() + 8_000,
    })

    await vi.waitFor(() => expect(followerCheckIn.fluxDeltaLabel).toBeNull())
  })

  it('shows the notice of a leader claim in a follower chat window and syncs its dismissal back', async () => {
    const namespace = `daily-checkin-notice:${crypto.randomUUID()}`
    const day = currentUtcDay()
    routes['POST /v1/checkin/claim'] = () => Response.json({
      status: 'claimed',
      day,
      rewardFlux: '5',
      grantedFlux: '5',
      balance: '5',
      currentStreak: 4,
    })

    // On Desktop, the leader runs the chat turn and the claim. The follower chat window shows the composer.
    const leader = createSyncedContext(namespace, 'leader-only')
    await vi.waitFor(() => expect(leader.runtime.isLeader()).toBe(true))
    const follower = createSyncedContext(namespace, 'follower-only')

    await signIn('user-electron', leader.pinia)
    await signIn('user-electron', follower.pinia)

    const leaderCheckIn = useCheckInStore(leader.pinia)
    const followerCheckIn = useCheckInStore(follower.pinia)
    expect(followerCheckIn.noticeVisible).toBe(false)

    await leaderCheckIn.claimBeforeOfficialChat()

    await vi.waitFor(() => expect(followerCheckIn.noticeVisible).toBe(true))
    expect(followerCheckIn.recentReward).toEqual({ amount: 5, day, currentStreak: 4 })

    followerCheckIn.dismissNotice()

    await vi.waitFor(() => expect(leaderCheckIn.noticeVisible).toBe(false))
    expect(followerCheckIn.noticeVisible).toBe(false)
    expect(leaderCheckIn.fluxDeltaLabel).toBe('+5')
  })

  it('loads monthly calendar data and supports manual claims from the Flux board', async () => {
    const day = currentUtcDay()
    const month = day.slice(0, 7)
    routes['GET /v1/checkin/calendar'] = () => Response.json({
      enabled: true,
      month,
      today: day,
      claimedToday: false,
      rewardFlux: '5',
      budgetRemaining: true,
      currentStreak: 2,
      longestStreak: 6,
      totalDays: 14,
      totalGrantedFlux: '70',
      lastClaimedDay: '2026-12-07',
      days: [
        { day: '2026-12-06', grantedFlux: '5', streakDays: 1, claimedAt: '2026-12-06T09:00:00Z' },
        { day: '2026-12-07', grantedFlux: '5', streakDays: 2, claimedAt: '2026-12-07T09:00:00Z' },
      ],
    })
    routes['POST /v1/checkin/claim'] = () => {
      serverFlux = 75
      return Response.json({
        status: 'claimed',
        day,
        rewardFlux: '5',
        grantedFlux: '5',
        balance: '75',
        currentStreak: 3,
        longestStreak: 6,
        totalDays: 15,
        totalGrantedFlux: '75',
      })
    }

    const checkIn = useCheckInStore()
    await signIn('user-calendar')

    const calendar = await checkIn.fetchCalendar(month)
    expect(calendar).not.toBeNull()
    expect(calendar?.enabled).toBe(true)
    expect(calendar?.currentStreak).toBe(2)
    expect(calendar?.longestStreak).toBe(6)
    expect(calendar?.totalDays).toBe(14)
    expect(calendar?.totalGrantedFlux).toBe(70)
    expect(calendar?.days).toHaveLength(2)

    const outcome = await checkIn.claimManually()
    expect(outcome?.status).toBe('claimed')
    expect(outcome?.currentStreak).toBe(3)
    expect(checkIn.recentReward).toEqual({ amount: 5, day, currentStreak: 3 })
    expect(checkIn.fluxDeltaLabel).toBe('+5')
  })

  it('returns null from fetchCalendar when Cloud responds 404 for older backends', async () => {
    routes['GET /v1/checkin/calendar'] = () => new Response(null, { status: 404 })
    const checkIn = useCheckInStore()
    await signIn('user-404')

    await expect(checkIn.fetchCalendar('2026-12')).resolves.toBeNull()
  })

  it('loads and caches lightweight menu status once per UTC day and resets on account switch', async () => {
    const day = currentUtcDay()
    routes['GET /v1/checkin/status'] = () => Response.json({
      enabled: true,
      day,
      claimed: false,
      currentStreak: 4,
    })

    const checkIn = useCheckInStore()
    await signIn('user-status-1')

    await checkIn.ensureStatusLoaded()
    await checkIn.ensureStatusLoaded()
    expect(calls).toHaveLength(1)
    expect(checkIn.menuEnabled).toBe(true)
    expect(checkIn.menuClaimedToday).toBe(false)
    expect(checkIn.menuCurrentStreak).toBe(4)

    await signIn('user-status-2')
    expect(checkIn.menuEnabled).toBe(false)
    expect(checkIn.menuCurrentStreak).toBe(0)
  })

  it('parses streak bonus reward metadata on calendar and claim responses', async () => {
    const day = currentUtcDay()
    const month = day.slice(0, 7)
    routes['GET /v1/checkin/calendar'] = () => Response.json({
      enabled: true,
      month,
      today: day,
      claimedToday: false,
      rewardFlux: '7',
      budgetRemaining: true,
      currentStreak: 2,
      longestStreak: 2,
      totalDays: 2,
      totalGrantedFlux: '11',
      lastClaimedDay: day,
      baseRewardFlux: '5',
      streakBonusFlux: '1',
      maxRewardFlux: '30',
      nextRewardFlux: '8',
      days: [],
    })
    routes['POST /v1/checkin/claim'] = () => Response.json({
      status: 'claimed',
      day,
      rewardFlux: '7',
      grantedFlux: '7',
      balance: '18',
      currentStreak: 3,
      longestStreak: 3,
      totalDays: 3,
      totalGrantedFlux: '18',
      baseRewardFlux: '5',
      streakBonusFlux: '1',
      maxRewardFlux: '30',
      nextRewardFlux: '8',
    })

    const checkIn = useCheckInStore()
    await signIn('user-streak-bonus')

    const calendar = await checkIn.fetchCalendar(month)
    expect(calendar?.rewardFlux).toBe(7)
    expect(calendar?.baseRewardFlux).toBe(5)
    expect(calendar?.streakBonusFlux).toBe(1)
    expect(calendar?.maxRewardFlux).toBe(30)
    expect(calendar?.nextRewardFlux).toBe(8)

    const outcome = await checkIn.claimManually()
    expect(outcome?.grantedFlux).toBe(7)
    expect(outcome?.streakBonusFlux).toBe(1)
    expect(outcome?.maxRewardFlux).toBe(30)
    expect(outcome?.nextRewardFlux).toBe(8)
  })
})
