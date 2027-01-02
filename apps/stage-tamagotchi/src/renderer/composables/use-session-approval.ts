import type { MaybeRefOrGetter } from 'vue'

import type { ApprovalGrantDetails, ApprovalGrantMode, ApprovalGrantScope, AutoGrantUnavailableReason, TurboLane } from '../../shared/eventa/terminal-approval'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { defineDeviceSetting, useDeviceSetting } from '@proj-airi/stage-shared/storage'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { millisecondsInMinute } from 'date-fns/constants'
import { computed, onScopeDispose, ref, shallowRef, toValue, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import * as v from 'valibot'

import { sessionApprovalGrant, sessionApprovalGrantDetails, sessionApprovalGrantPreview, turboLaneSchema } from '../../shared/eventa/terminal-approval'

// The settings that this module reads and writes.
defineDeviceSetting('chat', 'approval-consents')

/** A wider mode that the owner agreed to. */
export interface ApprovalConsentMode {
  lane: TurboLane
  mode: Exclude<ApprovalGrantMode, 'ask'>
}

/** A wider mode that waits for the owner, with the scope that its note shows and the token that freezes that scope. */
export interface ApprovalConsent extends ApprovalConsentMode {
  scope: ApprovalGrantScope
  token: string
  availableApps: string[]
  selectedApps: string[]
}

function mergeUniqueApps(...lists: Array<readonly (string | undefined)[] | undefined>): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of lists) {
    if (!list)
      continue
    for (const raw of list) {
      const trimmed = raw?.trim() ?? ''
      if (!trimmed)
        continue
      const key = trimmed.toLowerCase()
      if (seen.has(key))
        continue
      seen.add(key)
      out.push(trimmed)
    }
  }
  return out
}

function sameAppList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length)
    return false
  return left.every((item, idx) => item.toLowerCase() === right[idx].toLowerCase())
}

const LANES = ['terminal', 'computer_use'] as const

const rememberedSchema = v.array(v.strictObject({ lane: turboLaneSchema, mode: v.picklist(['auto', 'full']) }))

/** The modes that the owner turned on with Remember, on this device. The chat menu skips their note. */
export function useRememberedApprovalConsents() {
  const stored = useDeviceSetting<unknown>('chat.approval-consents', [])
  const remembered = computed<ApprovalConsentMode[]>(() => {
    const parsed = v.safeParse(rememberedSchema, stored.value)
    return parsed.success ? parsed.output : []
  })
  /** Whether the chat menu switches to this mode without its note. */
  const skipsNote = (lane: TurboLane, mode: ApprovalGrantMode) => remembered.value.some(item => item.lane === lane && item.mode === mode)
  return {
    remembered,
    skipsNote,
    remember(item: ApprovalConsentMode) {
      if (!skipsNote(item.lane, item.mode))
        stored.value = [...remembered.value, { lane: item.lane, mode: item.mode }]
    },
    /** The chat menu shows the note of this mode again. */
    forget(item: ApprovalConsentMode) {
      stored.value = remembered.value.filter(other => other.lane !== item.lane || other.mode !== item.mode)
    },
  }
}

/** The approval grants of Main for one chat. A mode that cannot start comes back with the reason of Main. */
export function useApprovalGrants() {
  const readDetails = useElectronEventaInvoke(sessionApprovalGrantDetails)
  const readPreview = useElectronEventaInvoke(sessionApprovalGrantPreview)
  const sendGrant = useElectronEventaInvoke(sessionApprovalGrant)

  return {
    /** The modes of both lanes. A chat that Main does not know has Ask. */
    async read(sessionId: string): Promise<Record<TurboLane, ApprovalGrantDetails>> {
      const [terminal, computerUse] = await Promise.all(LANES.map(lane => readDetails({ sessionId, lane })))
      return { terminal: terminal || { mode: 'ask' }, computer_use: computerUse || { mode: 'ask' } }
    },
    /** Undefined when Main does not answer this window. */
    async preview(sessionId: string, lane: TurboLane, mode: Exclude<ApprovalGrantMode, 'ask'>, allowedApps?: readonly string[]): Promise<{ scope: ApprovalGrantScope, token: string, availableApps: string[] } | { refusal: AutoGrantUnavailableReason } | undefined> {
      const result = await readPreview({ sessionId, lane, mode, ...(allowedApps?.length ? { allowedApps: [...allowedApps] } : {}) })
      if (result === false)
        return undefined
      if ('unavailableReason' in result)
        return { refusal: result.unavailableReason }
      const { token, availableApps, ...scope } = result
      return { scope, token, availableApps: availableApps ?? [] }
    },
    async grant(sessionId: string, lane: TurboLane, mode: ApprovalGrantMode, token?: string, allowedApps?: readonly string[]): Promise<AutoGrantUnavailableReason | undefined> {
      const result = await sendGrant({ sessionId, lane, mode, ...(token ? { token } : {}), ...(allowedApps?.length ? { allowedApps: [...allowedApps] } : {}) })
      return typeof result === 'object' && 'unavailableReason' in result ? result.unavailableReason : undefined
    },
  }
}

/**
 * The time that the minutes left of Auto read. The minutes change at each whole minute before an expiry, and Main
 * returns the lane to Ask at the expiry itself, so `onExpired` reads the modes again then. The clock moves only while
 * an expiry is ahead.
 */
export function useAutoExpiryClock(expiries: () => number[], onExpired: () => void) {
  const now = shallowRef(new Date())
  let tick: ReturnType<typeof setTimeout> | undefined
  function schedule() {
    clearTimeout(tick)
    now.value = new Date()
    const left = expiries().map(expiresAt => expiresAt - now.value.getTime())
    if (!left.length)
      return
    if (left.some(ms => ms <= 0)) {
      onExpired()
      return
    }
    tick = setTimeout(schedule, Math.min(...left.map(ms => ms % millisecondsInMinute || millisecondsInMinute)))
  }
  watch(expiries, schedule, { immediate: true })
  onScopeDispose(() => clearTimeout(tick))
  return now
}

/**
 * The approval of the desktop tools in one chat. Each lane has a mode. Before Main grants a wider mode, the menu shows a
 * note of what that mode allows. One note waits at a time, so a choice on the other lane closes the open one.
 */
export function useSessionApproval(
  sessionId: MaybeRefOrGetter<string | undefined>,
  options?: { onGrantApplied?: (lane: TurboLane, mode: ApprovalGrantMode) => void | Promise<void> },
) {
  const { t } = useI18n()
  /** The message of the chat menu for each reason that a mode cannot start. */
  const refusals: Record<AutoGrantUnavailableReason, () => string> = {
    workspace_unavailable: () => t('tamagotchi.stage.chat-window.computer-tools.approval-command-auto-unavailable'),
    foreground_unavailable: () => t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-foreground-unavailable'),
    foreground_denied: () => t('tamagotchi.stage.chat-window.computer-tools.approval-computer-use-auto-foreground-denied'),
    consent_stale: () => t('tamagotchi.stage.chat-window.computer-tools.approval-consent-stale'),
  }
  const { trackSettingsChanged } = useAnalytics()
  const grants = useApprovalGrants()
  const consents = useRememberedApprovalConsents()

  /** The modes as Main granted them. */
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
    const read = await grants.read(id)
    if (id === toValue(sessionId))
      details.value = read
  }

  const now = useAutoExpiryClock(() => LANES.flatMap(lane => details.value[lane].expiresAt ?? []), () => void refresh())

  function activeSession() {
    const id = toValue(sessionId)
    if (!id)
      error.value = t('tamagotchi.stage.chat-window.computer-tools.approval-session-unavailable')
    return id
  }

  /** Returns whether Main accepted the grant, and its details read after the grant show the mode. */
  async function apply(lane: TurboLane, mode: ApprovalGrantMode, token?: string, allowedApps?: readonly string[]): Promise<boolean> {
    const id = activeSession()
    if (!id)
      return false
    const previousMode = details.value[lane].mode
    busy.value = true
    error.value = ''
    // The picker moves at once. The description changes when Main returns the granted mode with its scope.
    picked.value = { ...picked.value, [lane]: mode }
    let accepted = false
    try {
      const refusal = await grants.grant(id, lane, mode, token, allowedApps)
      if (refusal)
        error.value = refusals[refusal]()
      accepted = !refusal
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
    const applied = accepted && id === toValue(sessionId) && details.value[lane].mode === mode
    if (applied) {
      try {
        await options?.onGrantApplied?.(lane, mode)
      }
      catch {
        // Post-grant refreshes must not revert or fail the granted approval state.
      }
    }
    if (applied && previousMode !== mode) {
      trackSettingsChanged({
        setting_name: lane === 'terminal' ? 'desktop_approval_mode_terminal' : 'desktop_approval_mode_computer_use',
        previous_value: previousMode,
        new_value: mode,
        source: 'chat_menu',
      })
    }
    return applied
  }

  async function openConsentPreview(lane: TurboLane, mode: Exclude<ApprovalGrantMode, 'ask'>, initialAllowedApps?: readonly string[]) {
    const id = activeSession()
    if (!id)
      return
    busy.value = true
    error.value = ''
    try {
      // The open note stays until the next one is ready, so one closes and the other opens in the same frame.
      const note = await grants.preview(id, lane, mode, initialAllowedApps)
      if (note && 'refusal' in note)
        error.value = refusals[note.refusal]()
      if (!note || 'refusal' in note || id !== toValue(sessionId)) {
        consent.value = undefined
        return
      }
      const selectedApps = mergeUniqueApps(note.scope.allowedApps, [note.scope.appName], initialAllowedApps)
      const availableApps = mergeUniqueApps(selectedApps, note.availableApps)
      remember.value = true
      consent.value = { lane, mode, scope: note.scope, token: note.token, availableApps, selectedApps }
    }
    catch (failure) {
      consent.value = undefined
      error.value = errorMessageFrom(failure) ?? t('tamagotchi.stage.chat-window.computer-tools.approval-error')
    }
    finally {
      busy.value = false
    }
  }

  /** A choice in the picker of one lane. A narrower mode, and a remembered mode, apply at once. */
  async function choose(lane: TurboLane, mode: ApprovalGrantMode) {
    if (busy.value || (consent.value?.lane === lane && consent.value.mode === mode))
      return
    error.value = ''
    if (mode === modes.value[lane] || mode === 'ask' || consents.skipsNote(lane, mode)) {
      consent.value = undefined
      if (mode !== modes.value[lane])
        await apply(lane, mode)
      return
    }
    await openConsentPreview(lane, mode)
  }

  function toggleConsentApp(appName: string) {
    const open = consent.value
    if (!open || open.lane !== 'computer_use' || open.mode !== 'auto')
      return
    const target = appName.trim()
    if (!target)
      return
    const key = target.toLowerCase()
    const exists = open.selectedApps.some(item => item.toLowerCase() === key)
    if (exists) {
      if (open.selectedApps.length <= 1)
        return
      consent.value = { ...open, selectedApps: open.selectedApps.filter(item => item.toLowerCase() !== key) }
      return
    }
    consent.value = { ...open, selectedApps: mergeUniqueApps(open.selectedApps, [target]) }
  }

  function addConsentApp(rawAppName: string) {
    const open = consent.value
    if (!open || open.lane !== 'computer_use' || open.mode !== 'auto')
      return
    const trimmed = rawAppName.trim()
    if (!trimmed)
      return
    consent.value = {
      ...open,
      availableApps: mergeUniqueApps(open.availableApps, [trimmed]),
      selectedApps: mergeUniqueApps(open.selectedApps, [trimmed]),
    }
  }

  async function editComputerUseApps() {
    if (busy.value)
      return
    const current = details.value.computer_use
    const existingApps = mergeUniqueApps(current.allowedApps, [current.appName])
    await openConsentPreview('computer_use', 'auto', existingApps.length > 0 ? existingApps : undefined)
  }

  async function agree() {
    const open = consent.value
    if (!open || busy.value)
      return
    const rememberChoice = remember.value
    let token = open.token
    let allowedApps: string[] | undefined
    if (open.lane === 'computer_use' && open.mode === 'auto') {
      const initialApps = mergeUniqueApps(open.scope.allowedApps, [open.scope.appName])
      if (!sameAppList(open.selectedApps, initialApps)) {
        const id = activeSession()
        if (!id)
          return
        busy.value = true
        error.value = ''
        try {
          const refreshed = await grants.preview(id, open.lane, open.mode, open.selectedApps)
          if (refreshed && 'refusal' in refreshed) {
            error.value = t(REFUSALS[refreshed.refusal].messageKey)
            return
          }
          if (!refreshed || id !== toValue(sessionId))
            return
          token = refreshed.token
          allowedApps = [...open.selectedApps]
        }
        catch (failure) {
          error.value = errorMessageFrom(failure) ?? t('tamagotchi.stage.chat-window.computer-tools.approval-error')
          return
        }
        finally {
          busy.value = false
        }
      }
      else if (open.selectedApps.length > 1) {
        allowedApps = [...open.selectedApps]
      }
    }
    consent.value = undefined
    // A refused grant, for example of a note that another window replaced, remembers nothing. The next choice of that
    // mode shows its note again, so a scope that the owner never saw never applies.
    if (await apply(open.lane, open.mode, token, allowedApps) && rememberChoice)
      consents.remember(open)
  }

  watch(() => toValue(sessionId), () => {
    consent.value = undefined
    picked.value = {}
    error.value = ''
    void refresh()
  }, { immediate: true })

  return {
    details,
    modes,
    consent,
    remember,
    busy,
    error,
    active,
    now,
    refresh,
    choose,
    agree,
    toggleConsentApp,
    addConsentApp,
    editComputerUseApps,
  }
}
