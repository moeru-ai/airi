import { SHERPAW_TRANSCRIPTION_PROVIDER_ID, xAsrBilingualZhEnInt8 } from '@proj-airi/provider-inference'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'

import { OFFICIAL_CHAT_MODEL_ID, OFFICIAL_CHAT_PROVIDER_ID, OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_TRANSCRIPTION_PROVIDER_ID, OFFICIAL_VISION_PROVIDER_ID } from '../../libs/providers/providers/official/constants'
import { useProviderConfigStore } from '../providers/config'
import { useProviderStore } from '../providers/provider'
import { useConsciousnessStore } from './consciousness'
import { useHearingStore } from './hearing'
import { useSpeechStore } from './speech'
import { useVisionStore } from './vision'

// Vision provider instances use a category prefix but share the official chat definition.
const officialModuleDefaults = {
  consciousness: { provider: OFFICIAL_CHAT_PROVIDER_ID, model: OFFICIAL_CHAT_MODEL_ID },
  hearing: { provider: OFFICIAL_TRANSCRIPTION_PROVIDER_ID, model: 'auto' },
  speech: { provider: OFFICIAL_SPEECH_PROVIDER_ID, model: 'auto' },
  vision: { provider: OFFICIAL_VISION_PROVIDER_ID, model: OFFICIAL_CHAT_MODEL_ID },
} as const

function needsOfficialModel(model: string, customName: string, managed: boolean) {
  return !model || (managed && (model !== OFFICIAL_CHAT_MODEL_ID || !!customName))
}

/** Both session transitions keep hearing on the model packaged with the Steam build. */
async function configureBundledHearing() {
  const providerStore = useProviderStore()
  const providerConfigStore = useProviderConfigStore()
  const hearingStore = useHearingStore()
  let changed = false
  const local = SHERPAW_TRANSCRIPTION_PROVIDER_ID
  if (!providerConfigStore.configuredProviders[local] || !providerConfigStore.addedProviders[local]) {
    await providerStore.initializeProvider(local)
    await providerStore.forceProviderConfigured(local)
    changed = true
  }
  if (providerConfigStore.getProviderConfig(local)?.model !== xAsrBilingualZhEnInt8.id) {
    await providerConfigStore.patchProviderConfig(local, { model: xAsrBilingualZhEnInt8.id, modelLanguageFilter: 'all' })
    changed = true
  }
  if (hearingStore.activeTranscriptionProvider !== local || hearingStore.activeTranscriptionModel !== 'sherpaw' || hearingStore.activeCustomModelName) {
    hearingStore.activeTranscriptionProvider = local
    hearingStore.activeTranscriptionModel = 'sherpaw'
    hearingStore.activeCustomModelName = ''
    changed = true
  }
  if (hearingStore.rephraseProvider || hearingStore.rephraseModel) {
    hearingStore.rephraseProvider = ''
    hearingStore.rephraseModel = ''
    changed = true
  }
  return changed
}

/**
 * Reads the last known official transcription catalog.
 *
 * Use when:
 * - Authentication defaults decide whether official transcription can be configured and selected.
 *   The decision must not wait for the network. {@link refreshOfficialTranscriptionCatalog} updates the state later.
 *
 * Returns:
 * - `listed: false` only after the server answered with no models, that is, the operator delisted it.
 * - The server default model and the listed model ids, or `null` for both before a catalog loaded.
 */
function readOfficialTranscriptionListing(): { listed: boolean, defaultModel: string | null, modelIds: string[] | null } {
  const providerStore = useProviderStore()
  const listed = providerStore.providerAvailabilityOverrides[OFFICIAL_TRANSCRIPTION_PROVIDER_ID] !== false
  const models = providerStore.getModelsForProvider(OFFICIAL_TRANSCRIPTION_PROVIDER_ID)
  if (models.length === 0)
    return { listed, defaultModel: null, modelIds: null }

  return {
    listed,
    defaultModel: providerStore.getDefaultModelForProvider(OFFICIAL_TRANSCRIPTION_PROVIDER_ID),
    modelIds: models.map(model => model.id),
  }
}

/**
 * Loads the official transcription catalog from the server and stores its availability.
 *
 * Use when:
 * - A signed-in session starts. Run it outside the authentication queue, then apply the defaults again.
 *
 * Returns:
 * - `true` when the server answered. A failed request returns `false` and keeps the last known state.
 */
export async function refreshOfficialTranscriptionCatalog(): Promise<boolean> {
  const providerStore = useProviderStore()
  if (isCustomProvidersDisabled())
    return false
  const catalog = await providerStore.fetchModelsForProvider(OFFICIAL_TRANSCRIPTION_PROVIDER_ID)
  if (catalog.available === undefined)
    return false

  await providerStore.setProviderAvailabilityOverride(OFFICIAL_TRANSCRIPTION_PROVIDER_ID, catalog.available)
  return true
}

/**
 * Applies official defaults to empty inference modules.
 *
 * The caller must own synchronized Pinia leadership. This command keeps the
 * configuration of each custom provider unchanged. It configures the official
 * choice for every module, then applies it only to empty or incomplete
 * official selections. Provider setup completes before module selections
 * become visible to other windows.
 *
 * @returns `true` when the command changes module or provider state.
 */
export async function configureAsDefaultsIfEmpty(): Promise<boolean> {
  const consciousnessStore = useConsciousnessStore()
  const hearingStore = useHearingStore()
  const speechStore = useSpeechStore()
  const visionStore = useVisionStore()

  const managed = isCustomProvidersDisabled()
  const needsConsciousnessDefault = !consciousnessStore.activeProvider || (managed && consciousnessStore.activeProvider !== OFFICIAL_CHAT_PROVIDER_ID)
  const usesOfficialConsciousness = consciousnessStore.activeProvider === officialModuleDefaults.consciousness.provider
  const needsHearingDefault = !hearingStore.activeTranscriptionProvider
  const usesOfficialHearing = hearingStore.activeTranscriptionProvider === officialModuleDefaults.hearing.provider
  const needsSpeechDefault = managed
    ? speechStore.activeSpeechProvider !== OFFICIAL_SPEECH_PROVIDER_ID
    : speechStore.enabled && (!speechStore.activeSpeechProvider || speechStore.activeSpeechProvider === 'speech-noop')
  const usesOfficialSpeech = speechStore.activeSpeechProvider === officialModuleDefaults.speech.provider
  const needsVisionDefault = !visionStore.activeProvider || (managed && visionStore.activeProvider !== OFFICIAL_VISION_PROVIDER_ID)
  const usesOfficialVision = visionStore.activeProvider === officialModuleDefaults.vision.provider

  const providerStore = useProviderStore()
  const providerConfigStore = useProviderConfigStore()
  const managedOfficialProviders = new Set<string>(Object.values(officialModuleDefaults).map(module => module.provider))
  const officialTranscription = managed ? { listed: false, defaultModel: null, modelIds: null } : readOfficialTranscriptionListing()
  const hearingDefaultModel = officialTranscription.defaultModel ?? officialModuleDefaults.hearing.model

  let changed = false
  // The server can delist official transcription. Then it is neither configured nor selected.
  if (!officialTranscription.listed) {
    managedOfficialProviders.delete(OFFICIAL_TRANSCRIPTION_PROVIDER_ID)
    if (providerConfigStore.configuredProviders[OFFICIAL_TRANSCRIPTION_PROVIDER_ID] || providerConfigStore.addedProviders[OFFICIAL_TRANSCRIPTION_PROVIDER_ID]) {
      await providerStore.setProviderUnconfigured(OFFICIAL_TRANSCRIPTION_PROVIDER_ID)
      changed = true
    }
    if (usesOfficialHearing) {
      hearingStore.activeTranscriptionProvider = ''
      hearingStore.activeTranscriptionModel = ''
      hearingStore.activeCustomModelName = ''
      changed = true
    }
  }

  for (const provider of managedOfficialProviders) {
    if (providerConfigStore.configuredProviders[provider] && providerConfigStore.addedProviders[provider])
      continue

    await providerStore.initializeProvider(provider)
    await providerStore.forceProviderConfigured(provider)
    changed = true
  }

  if (managed && await configureBundledHearing())
    changed = true

  if (needsConsciousnessDefault) {
    consciousnessStore.customModelName = ''
    consciousnessStore.activeProvider = officialModuleDefaults.consciousness.provider
    consciousnessStore.activeModel = officialModuleDefaults.consciousness.model
    changed = true
  }
  else if (usesOfficialConsciousness && needsOfficialModel(consciousnessStore.activeModel, consciousnessStore.customModelName, managed)) {
    consciousnessStore.customModelName = ''
    consciousnessStore.activeModel = officialModuleDefaults.consciousness.model
    changed = true
  }

  // A delisted provider gets no default. The hearing selection stays empty.
  if (officialTranscription.listed && needsHearingDefault) {
    hearingStore.activeCustomModelName = ''
    hearingStore.activeTranscriptionProvider = officialModuleDefaults.hearing.provider
    hearingStore.activeTranscriptionModel = hearingDefaultModel
    changed = true
  }
  // A model that the server no longer lists is replaced with the server default.
  // Before a catalog loads, there are no model ids, so the selection stays.
  else if (officialTranscription.listed && usesOfficialHearing && (
    !hearingStore.activeTranscriptionModel
    || (officialTranscription.modelIds !== null && !officialTranscription.modelIds.includes(hearingStore.activeTranscriptionModel))
  )) {
    hearingStore.activeCustomModelName = ''
    hearingStore.activeTranscriptionModel = hearingDefaultModel
    changed = true
  }

  if (needsSpeechDefault) {
    speechStore.activeSpeechVoiceId = ''
    speechStore.activeSpeechProvider = officialModuleDefaults.speech.provider
    speechStore.activeSpeechModel = officialModuleDefaults.speech.model
    changed = true
  }
  else if (usesOfficialSpeech && !speechStore.activeSpeechModel) {
    speechStore.activeSpeechVoiceId = ''
    speechStore.activeSpeechModel = officialModuleDefaults.speech.model
    changed = true
  }

  if (needsVisionDefault) {
    visionStore.customModelName = ''
    visionStore.activeProvider = officialModuleDefaults.vision.provider
    visionStore.activeModel = officialModuleDefaults.vision.model
    changed = true
  }
  else if (usesOfficialVision && needsOfficialModel(visionStore.activeModel, visionStore.customModelName, managed)) {
    visionStore.customModelName = ''
    visionStore.activeModel = officialModuleDefaults.vision.model
    changed = true
  }

  return changed
}

/**
 * Removes provider state that is valid only during an authenticated session.
 *
 * The caller must own synchronized Pinia leadership. Custom module selections
 * remain unchanged. An official speech selection falls back to No Speech so
 * the speech pipeline keeps its account-free disabled state after logout.
 *
 * @returns `true` when the command changes module or provider state.
 */
export async function unconfigureAuthenticationProviders(): Promise<boolean> {
  const consciousnessStore = useConsciousnessStore()
  const hearingStore = useHearingStore()
  const speechStore = useSpeechStore()
  const visionStore = useVisionStore()
  const providerStore = useProviderStore()
  const providerConfigStore = useProviderConfigStore()
  const managed = isCustomProvidersDisabled()
  let changed = managed && await configureBundledHearing()

  if ((managed && consciousnessStore.activeProvider) || providerConfigStore.providers[consciousnessStore.activeProvider]?.configuredBy === 'authentication') {
    consciousnessStore.activeProvider = ''
    consciousnessStore.activeModel = ''
    consciousnessStore.customModelName = ''
    changed = true
  }

  if (providerConfigStore.providers[hearingStore.activeTranscriptionProvider]?.configuredBy === 'authentication') {
    hearingStore.activeTranscriptionProvider = ''
    hearingStore.activeTranscriptionModel = ''
    hearingStore.activeCustomModelName = ''
    changed = true
  }

  if ((managed && speechStore.activeSpeechProvider !== 'speech-noop') || providerConfigStore.providers[speechStore.activeSpeechProvider]?.configuredBy === 'authentication') {
    speechStore.activeSpeechProvider = 'speech-noop'
    speechStore.activeSpeechModel = ''
    speechStore.activeSpeechVoiceId = ''
    speechStore.activeSpeechVoice = undefined
    changed = true
  }

  if ((managed && visionStore.activeProvider) || providerConfigStore.providers[visionStore.activeProvider]?.configuredBy === 'authentication') {
    visionStore.activeProvider = ''
    visionStore.activeModel = ''
    visionStore.customModelName = ''
    changed = true
  }

  for (const [providerId, provider] of Object.entries(providerConfigStore.providers)) {
    if (provider.configuredBy !== 'authentication')
      continue

    const isPersistedAsAdded = providerConfigStore.addedProviders[providerId]
    if (provider.status === 'unconfigured' && !isPersistedAsAdded)
      continue

    await providerStore.setProviderUnconfigured(providerId)
    changed = true
  }

  return changed
}
