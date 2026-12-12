import type { MaybeRefOrGetter } from 'vue'

import type { ApprovalGrantDetails, ApprovalGrantMode, ApprovalGrantPreview, ApprovalGrantResult, ApprovalGrantScope, AutoGrantUnavailableReason, TurboLane } from '../../shared/eventa/terminal-approval'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { useLocalStorage } from '@vueuse/core'
import { millisecondsInMinute } from 'date-fns/constants'
import { computed, onScopeDispose, ref, shallowRef, toValue, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import * as v from 'valibot'

import { sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview, turboLaneSchema } from '../../shared/eventa/terminal-approval'

/** A wider mode that the owner agreed to. */
export interface ApprovalConsentMode {
  lane: TurboLane
  mode: Exclude<ApprovalGrantMode, 'ask'>
}

/** A wider mode that waits for the owner, with the scope that its note shows and the token that freezes that scope. */
export interface ApprovalConsent extends ApprovalConsentMode {
  scope: ApprovalGrantScope
  token: string
}

const LANES = ['terminal', 'computer_use'] as const

const UNAVAILABLE_KEYS: Record<AutoGrantUnavailableReason, string> = {
  workspace_unavailable: 'approval-command-auto-unavailable',
  foreground_unavailable: 'approval-computer-use-auto-foreground-unavailable',
  foreground_denied: 'approval-computer-use-auto-foreground-denied',
}

const rememberedSchema = v.array(v.strictObject({ lane: turboLaneSchema, mode: v.picklist(['auto', 'full']) }))

/**
 * The modes that the owner turned on with Remember on, on this device. The chat menu then switches to such a mode at once,
 * and Settings > MCP shows the notes again.
 */
export function useRememberedApprovalConsents() {
  const stored = useLocalStorage<unknown>('ui/chat/settings/approval-consents', [])
  const remembered = computed<ApprovalConsentMode[]>(() => {
    const parsed = v.safeParse(rememberedSchema, stored.value)
    return parsed.success ? parsed.output : []
  })
  const has = (lane: TurboLane, mode: ApprovalGrantMode) => remembered.value.some(item => item.lane === lane && item.mode === mode)
  return {
    remembered,
    has,
    remember(item: ApprovalConsentMode) {
      if (!has(item.lane, item.mode))
        stored.value = [...remembered.value, { lane: item.lane, mode: item.mode }]
    },
    clear() {
      stored.value = []
    },
  }
}

/**
 * The approval of the desktop tools in one chat. Each lane has a mode. Before Main grants a wider mode, the menu shows a
 * note of what that mode allows. One note waits at a time, so a choice on the other lane closes the open one.
 */
export function useSessionApproval(sessionId: MaybeRefOrGetter<string | undefined>) {
  const { t } = useI18n()
  const readDetails = useElectronEventaInvoke(sessionApprovalGrantDetails)
  const preview = useElectronEventaInvoke(sessionApprovalGrantPreview)
  const grant = useElectronEventaInvoke(sessionApprovalGrant)
  const consents = useRememberedApprovalConsents()
  /** The time that the minutes left of Auto read. It moves only while Auto is on. */
  const now = shallowRef(new Date())

  /** The modes as Main reads them, with their scope and expiry. The descriptions read only these. */
  const details = ref<Record<TurboLane, ApprovalGrantDetails>>({ terminal: { mode: 'ask' }, computer_use: { mode: 'ask' } })
  /** A mode that the owner chose and Main has not granted yet. The picker shows it at once. */
  const picked = ref<Partial<Record<TurboLane, ApprovalGrantMode>>>({})
  const modes = computed<Record<TurboLane, ApprovalGrantMode>>(() => ({
    terminal: picked.value.terminal ?? details.value.terminal.mode,
    computer_use: picked.value.computer_use ?? details.value.computer_use.mode,
  }))
  /** The note that waits for the owner. */
  const consent = shallowRef<ApprovalConsent>()
  /** Remember starts on: the owner needs the note of a mode only the first time. */
  const remember = ref(true)
  const busy = ref(false)
  const error = ref('')
  const active = computed(() => LANES.some(lane => modes.value[lane] !== 'ask'))

  async function refresh() {
    const id = toValue(sessionId)
    if (!id) {
      details.value = { terminal: { mode: 'ask' }, computer_use: { mode: 'ask' } }
      return
    }
    const [terminal, computerUse] = await Promise.all(LANES.map(lane => readDetails({ sessionId: id, lane })))
    if (id === toValue(sessionId))
      details.value = { terminal: terminal || { mode: 'ask' }, computer_use: computerUse || { mode: 'ask' } }
  }

  function unavailable(result: ApprovalGrantResult | ApprovalGrantPreview) {
    if (typeof result !== 'object' || !('unavailableReason' in result))
      return false
    error.value = t(`tamagotchi.stage.chat-window.computer-tools.${UNAVAILABLE_KEYS[result.unavailableReason]}`)
    return true
  }

  function activeSession() {
    const id = toValue(sessionId)
    if (!id)
      error.value = t('tamagotchi.stage.chat-window.computer-tools.approval-session-unavailable')
    return id
  }

  async function apply(lane: TurboLane, mode: ApprovalGrantMode, token?: string) {
    const id = activeSession()
    if (!id)
      return
    busy.value = true
    error.value = ''
    // The picker moves at once. The description changes when Main returns the granted mode with its scope.
    picked.value = { ...picked.value, [lane]: mode }
    try {
      unavailable(await grant({ sessionId: id, lane, mode, ...(token ? { token } : {}) }))
    }
    catch (failure) {
      error.value = errorMessageFrom(failure) ?? t('tamagotchi.stage.chat-window.computer-tools.approval-error')
    }
    finally {
      await refresh().catch(() => {})
      const { [lane]: _done, ...rest } = picked.value
      picked.value = rest
      busy.value = false
    }
  }

  /** A choice in the picker of one lane. A narrower mode, and a remembered mode, apply at once. */
  async function choose(lane: TurboLane, mode: ApprovalGrantMode) {
    if (busy.value)
      return
    const open = consent.value
    if (open?.lane === lane && open.mode === mode)
      return
    error.value = ''
    if (mode === modes.value[lane] || mode === 'ask' || consents.has(lane, mode)) {
      consent.value = undefined
      if (mode !== modes.value[lane])
        await apply(lane, mode)
      return
    }
    const id = activeSession()
    if (!id)
      return
    busy.value = true
    try {
      // The open note stays until the next one is ready, so one closes and the other opens in the same frame.
      const scope = await preview({ sessionId: id, lane, mode })
      if (scope === false || unavailable(scope) || !('token' in scope) || id !== toValue(sessionId)) {
        consent.value = undefined
        return
      }
      const { token, ...shown } = scope
      remember.value = true
      consent.value = { lane, mode, scope: shown, token }
    }
    catch (failure) {
      consent.value = undefined
      error.value = errorMessageFrom(failure) ?? t('tamagotchi.stage.chat-window.computer-tools.approval-error')
    }
    finally {
      busy.value = false
    }
  }

  async function agree() {
    const open = consent.value
    if (!open || busy.value)
      return
    if (remember.value)
      consents.remember(open)
    consent.value = undefined
    await apply(open.lane, open.mode, open.token)
  }

  function dismiss() {
    consent.value = undefined
  }

  watch(() => toValue(sessionId), () => {
    consent.value = undefined
    picked.value = {}
    error.value = ''
    void refresh()
  }, { immediate: true })

  // The minutes left of Auto change at each whole minute before its expiry, and Main returns the lane to Ask at the
  // expiry itself. One timer waits for the next of these moments, and only while a lane has Auto on.
  let tick: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    clearTimeout(tick)
    now.value = new Date()
    const left = LANES.flatMap(lane => details.value[lane].expiresAt ?? []).map(expiresAt => expiresAt - now.value.getTime())
    if (!left.length)
      return
    if (left.some(ms => ms <= 0)) {
      void refresh()
      return
    }
    tick = setTimeout(schedule, Math.min(...left.map(ms => ms % millisecondsInMinute || millisecondsInMinute)))
  }
  watch(details, schedule, { immediate: true })
  onScopeDispose(() => clearTimeout(tick))

  return { details, modes, consent, remember, busy, error, active, now, refresh, choose, agree, dismiss }
}
