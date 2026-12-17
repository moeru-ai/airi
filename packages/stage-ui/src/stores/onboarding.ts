import type {} from 'pinia-plugin-synced'

import type { DeviceSetupFeature } from '../libs/onboarding/device-setup-pages'

import { speakerModel } from '@proj-airi/stage-shared/speaker-model'
import { defineProfileSetting, getProfileSettingValue, setProfileSettingValue, softDeleteProfileSetting } from '@proj-airi/stage-shared/storage'
import { defineStore } from 'pinia'
import { number, object, picklist, record, safeParse, string } from 'valibot'
import { computed, ref, watch } from 'vue'

import { orderDeviceSetupPages } from '../libs/onboarding/device-setup-pages'
import { isSherpawModelBundled } from '../libs/providers/providers/sherpaw/model-assets'
import { useAuthStore } from './auth'
import { useDevicePermissionsStore } from './device-permissions'
import { useProviderConfigStore } from './providers/config'
import { useVoiceprintStore } from './voiceprint'

// The settings that this module reads and writes.
defineProfileSetting('onboarding', 'legacy-completed', { syncGroup: 'none' })
defineProfileSetting('onboarding', 'legacy-skipped', { syncGroup: 'none' })

const essentialProviderIds = ['openai', 'azure-openai', 'anthropic', 'google-generative-ai', 'openrouter-ai', 'ollama', 'deepseek', 'openai-compatible', 'official-provider'] as const
const credentialBasedEssentialProviderIds = ['openai', 'azure-openai', 'anthropic', 'google-generative-ai', 'openrouter-ai', 'deepseek'] as const

/** A step and the version of it that the user saw. A higher version shows the step again. */
export interface OnboardingStepVersion {
  id: string
  version: number
}

/**
 * - `done`: the user finished the step.
 * - `later`: the user postponed an optional step. It shows again when its version increases.
 */
export type OnboardingStepOutcome = 'done' | 'later'

export interface OnboardingStepRecord {
  version: number
  outcome: OnboardingStepOutcome
  /** Milliseconds since the epoch. */
  at: number
}

/**
 * When a shared step applies:
 * - `provider-setup`: only while the device needs a chat provider. A signed-in user or a provider configured at startup skips it.
 * - `device`: on every device that has something to set up for it, for example permissions. Signing in does not skip it.
 */
export type OnboardingStepScope = 'provider-setup' | 'device'

export interface SharedOnboardingStep extends OnboardingStepVersion {
  scope: OnboardingStepScope
}

/**
 * The steps that can open onboarding at startup. A step opens it when the step applies and
 * this device has no record of its current version. Host steps from `extraSteps` show only
 * inside a flow that a shared step opened, because the host renders them in another window on desktop.
 */
export const sharedOnboardingSteps: readonly SharedOnboardingStep[] = Object.freeze([
  { id: 'welcome', version: 1, scope: 'provider-setup' },
  { id: 'provider-selection', version: 1, scope: 'provider-setup' },
  { id: 'provider-configuration', version: 1, scope: 'provider-setup' },
  { id: 'model-selection', version: 1, scope: 'provider-setup' },
  { id: 'permissions', version: 1, scope: 'device' },
])

const stepRecordsKey = defineProfileSetting('onboarding', 'steps', { syncGroup: 'preferences' })
const stepRecordsSchema = record(string(), object({
  version: number(),
  outcome: picklist(['done', 'later']),
  at: number(),
}))

/** True when the records have no entry for the step's current version. It does not check whether the step applies. */
export function isStepPending(records: Record<string, OnboardingStepRecord>, step: OnboardingStepVersion) {
  const stepRecord = records[step.id]
  return !stepRecord || stepRecord.version < step.version
}

function hasNonEmptyText(value: unknown): boolean {
  return typeof value === 'string' && value.trim().length > 0
}

function readStepRecords(): Record<string, OnboardingStepRecord> {
  // NOTICE:
  // Older versions stored only `onboarding/completed` and `onboarding/skipped` (migrated to legacy setting keys).
  // Give each step of that time a record at version 1, so an upgrade does not reopen onboarding.
  const legacyCompleted = getProfileSettingValue('onboarding.legacy-completed') === true
    || getProfileSettingValue('onboarding.legacy-completed') === 'true'
  const legacySkipped = getProfileSettingValue('onboarding.legacy-skipped') === true
    || getProfileSettingValue('onboarding.legacy-skipped') === 'true'
  if (legacyCompleted || legacySkipped) {
    const at = Date.now()
    const outcome: OnboardingStepOutcome = legacyCompleted ? 'done' : 'later'
    // The steps of that time, not the current shared steps. A step added later, for example
    // `permissions`, must stay pending. `analytics-notice` and `step-permissions` were host steps.
    const legacyStepIds = ['welcome', 'provider-selection', 'provider-configuration', 'model-selection', 'analytics-notice', 'step-permissions']
    const migrated = Object.fromEntries(legacyStepIds.map(id => [id, { version: 1, outcome, at }]))
    setProfileSettingValue(stepRecordsKey, { ...migrated, ...parseStepRecords() })
    softDeleteProfileSetting('onboarding.legacy-completed')
    softDeleteProfileSetting('onboarding.legacy-skipped')
  }

  return parseStepRecords()
}

/** A missing or unreadable value has no records, so every applicable step shows. */
function parseStepRecords(): Record<string, OnboardingStepRecord> {
  try {
    const stored = getProfileSettingValue(stepRecordsKey)
    const raw = typeof stored === 'string' ? JSON.parse(stored) : (stored ?? {})
    const parsed = safeParse(stepRecordsSchema, raw)
    return parsed.success ? parsed.output : {}
  }
  catch {
    return {}
  }
}

const useOnboardingStateStore = defineStore('onboarding-state', () => {
  // Pinia owns live cross-window state. Persistence is command-driven so
  // storage events cannot become a second state propagation channel.
  const stepRecords = ref<Record<string, OnboardingStepRecord>>(readStepRecords())
  // This counter is a transient cross-window command. The Electron onboarding
  // renderer owns the actual BrowserWindow close side effect.
  const closeRequestId = ref(0)

  async function recordSteps(steps: readonly OnboardingStepVersion[], outcome: OnboardingStepOutcome) {
    const at = Date.now()
    stepRecords.value = {
      ...stepRecords.value,
      ...Object.fromEntries(steps.map(step => [step.id, { version: step.version, outcome, at }])),
    }
    setProfileSettingValue(stepRecordsKey, stepRecords.value)
  }

  /**
   * Sign-in replaces provider setup, so its steps count as done. A later sign-out does not open them again.
   * The close request ends provider setup in every window. A window with pending device steps goes on with them.
   */
  async function closeAfterAuthentication() {
    await recordSteps(sharedOnboardingSteps.filter(step => step.scope === 'provider-setup'), 'done')
    closeRequestId.value += 1
  }

  async function resetSetupState() {
    stepRecords.value = {}
    softDeleteProfileSetting(stepRecordsKey)
  }

  return {
    closeAfterAuthentication,
    closeRequestId,
    recordSteps,
    resetSetupState,
    stepRecords,
  }
}, {
  synced: {
    actions: [
      'closeAfterAuthentication',
      'recordSteps',
      'resetSetupState',
    ],
    state: true,
  },
})

export const useOnboardingStore = defineStore('onboarding', () => {
  const providerStore = useProviderConfigStore()
  const authStore = useAuthStore()
  const onboardingStateStore = useOnboardingStateStore()
  const devicePermissionsStore = useDevicePermissionsStore()
  const voiceprintStore = useVoiceprintStore()
  const closeRequestId = computed(() => onboardingStateStore.closeRequestId)
  const stepRecords = computed(() => onboardingStateStore.stepRecords)

  // This is renderer-local view state and never crosses the Pinia channel.
  const showingSetup = ref(false)

  // Check if any essential provider is configured
  const hasEssentialProviderConfigured = computed(() => {
    return essentialProviderIds.some(providerId => providerStore.configuredProviders[providerId])
  })

  // Persisted provider status ('configured') is restored synchronously from
  // localStorage by useProviderConfigStore, so this snapshot is available at
  // store creation. It is intentionally NOT reactive: providers configured
  // during the onboarding flow itself must not close the dialog mid-flow.
  const hadEssentialProviderConfiguredAtStartup = hasEssentialProviderConfigured.value

  // Fallback for app startup timing:
  // If configured state has not been revalidated yet, infer "configured"
  // from persisted essential credentials.
  const hasEssentialProviderCredentialConfigured = computed(() => {
    return credentialBasedEssentialProviderIds.some((providerId) => {
      const providerConfig = providerStore.getProviderConfig(providerId)
      if (!providerConfig) {
        return false
      }

      return hasNonEmptyText(providerConfig.apiKey)
    })
  })

  // The voiceprint page needs the bundled voiceprint model, so onboarding starts no 28 MB download. Only desktop bundles it.
  // Like the provider snapshot, this is not reactive. The page saves a voiceprint, and a reactive check then removes the page.
  const deviceSetupFeatures: readonly DeviceSetupFeature[] = isSherpawModelBundled(speakerModel.id) && voiceprintStore.usable.length === 0
    ? [{
        key: 'voiceprint',
        // The enrollment records from the microphone.
        requires: ['microphone'],
        titleKey: 'settings.pages.modules.hearing.voiceprint.title',
        icon: 'i-mingcute:voice-line',
        onKey: 'settings.dialogs.onboarding.voiceprint.on',
        offKey: 'settings.dialogs.onboarding.voiceprint.off',
        done: () => voiceprintStore.usable.length > 0,
      }]
    : []

  /** The pages of the `permissions` step: the permissions of the host, and the features that need them. */
  const deviceSetupPages = computed(() => orderDeviceSetupPages(devicePermissionsStore.permissions, deviceSetupFeatures))

  const needsProviderSetup = computed(() =>
    !authStore.isAuthenticated
    && !authStore.token
    && !hadEssentialProviderConfiguredAtStartup,
  )

  /** True when the step concerns the user now. It does not read the records. See `OnboardingStepScope`. */
  function isApplicable(step: SharedOnboardingStep) {
    if (step.scope === 'provider-setup')
      return needsProviderSetup.value
    // A device step needs something to set up on this device. The permissions step needs a page, for example a
    // permission that the host registered, or the voiceprint on a desktop that needs no microphone permission.
    if (step.id === 'permissions')
      return deviceSetupPages.value.length > 0
    return true
  }

  /** The shared steps that the flow shows, in flow order. */
  const pendingSharedSteps = computed(() => {
    const applicableSteps = sharedOnboardingSteps.filter(isApplicable)
    // The provider steps share state in memory. Configuration needs the selected provider, and
    // model selection needs its models. So a new version of one of them shows the whole group.
    const providerSetupPending = applicableSteps.some(step => step.scope === 'provider-setup' && isStepPending(stepRecords.value, step))
    return applicableSteps.filter(step => isStepPending(stepRecords.value, step) || (providerSetupPending && step.scope === 'provider-setup'))
  })

  // A route that must not show onboarding, for example the sign-in callback of the web, sets `meta.onboarding: false`.
  // The host checks it, because the route changes without a reactive source in this store.
  const needsOnboarding = computed(() => pendingSharedSteps.value.length > 0)

  // Keep in-memory display flag aligned with persisted onboarding status
  // when setup is completed from another window (desktop multi-window case).
  watch(needsOnboarding, (needSetup) => {
    if (!needSetup) {
      showingSetup.value = false
    }
  })

  function recordSteps(steps: readonly OnboardingStepVersion[], outcome: OnboardingStepOutcome) {
    return onboardingStateStore.recordSteps(steps, outcome)
  }

  /** Ends provider setup after sign-in. The flow stays open when a device step is still pending, for example permissions. */
  async function closeAfterAuthentication() {
    await onboardingStateStore.closeAfterAuthentication()
    if (pendingSharedSteps.value.length === 0)
      showingSetup.value = false
  }

  function resetSetupState() {
    showingSetup.value = false
    return onboardingStateStore.resetSetupState()
  }

  // Force show setup dialog
  function forceShowSetup() {
    showingSetup.value = true
  }

  return {
    showingSetup,
    closeRequestId,
    stepRecords,
    pendingSharedSteps,
    deviceSetupPages,
    hasEssentialProviderConfigured,
    hasEssentialProviderCredentialConfigured,
    needsOnboarding,

    recordSteps,
    closeAfterAuthentication,
    resetSetupState,
    forceShowSetup,
  }
})
