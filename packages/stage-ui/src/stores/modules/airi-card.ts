import type { Card, ccv3 } from '@proj-airi/ccc'
import type {
  Live2DExpressionControl,
  Live2DModelControls,
  Live2DMotionControl,
} from '@proj-airi/stage-ui-live2d/controls/manifest'
import type { Live2DControlPolicy } from '@proj-airi/stage-ui-live2d/types/avatar-model'
import type { InferOutput } from 'valibot'

import type { DocumentFields, DocumentSnapshot, DocumentSyncClient, LocalDocumentChanges } from '../../libs/document-sync'
import type { CardModuleDefaults, CardProviderModule } from '../../services/airi-card-modules'
import type { AiriCard, AiriExtension } from '../../types/airiCard'
import type { CharacterAvatarModelReference } from '../../types/avatar-model'

import localeMessages from '@proj-airi/i18n/locales'

import { errorMessageFrom } from '@moeru/std'
import { marketCardDocumentId } from '@proj-airi/server-sdk-shared/v2'
import { defineProfileSetting, getProfileSettingValue, PROFILE_CHAT_SCOPE_ID, readDeletedCharacterIds, setProfileSettingValue, softDeleteProfileSetting, useProfileCharactersRef, useProfileSetting } from '@proj-airi/stage-shared/storage'
import { inspectLive2DModelControls } from '@proj-airi/stage-ui-live2d/controls/manifest'
import { isLive2DControlEnabled } from '@proj-airi/stage-ui-live2d/controls/policy'
import { isEqual } from 'es-toolkit'
import { nanoid } from 'nanoid'
import { defineStore, getActivePinia, storeToRefs } from 'pinia'
import { array, looseObject, object, parse, parseJson, pipe, record, safeParse, string, unknown } from 'valibot'
import { computed, onScopeDispose, ref, shallowReactive, shallowRef, toRaw } from 'vue'
import { useI18n } from 'vue-i18n'
import { toast } from 'vue-sonner'

import { useAnalytics } from '../../composables/use-analytics'
import { DEFAULT_ARTISTRY_WIDGET_SPAWNING_PROMPT } from '../../constants/prompts/character-defaults'
import { formatLive2DActPrompt } from '../../constants/prompts/live2d-act'
import { documentMirrorRepo } from '../../database/repos/account-sync.repo'
import { chatSessionsRepo } from '../../database/repos/chat-sessions.repo'
import { documentSyncRepo } from '../../database/repos/document-sync.repo'
import { memoryRepo } from '../../database/repos/memory.repo'
import { trashRepo } from '../../database/repos/trash.repo'
import { CHARACTER_CARDS_FEED, createMirroredDocumentClient } from '../../libs/account-sync/document-feed'
import { authedFetch } from '../../libs/auth-fetch'
import { joinCard, splitCard } from '../../libs/character-card-sync'
import { fetchCloudCharacterTemplate, servesDeviceLanguage } from '../../libs/character-templates'
import { createDocumentSyncClient, syncedValues, synchronize } from '../../libs/document-sync'
import { ACCOUNT_SYNC_FLAG, MARKET_CHARACTER_TEMPLATE_FLAG } from '../../libs/feature-flags'
import { captureAnalyticsEvent } from '../../libs/product-signals'
import { getCloudUrl, SERVER_URL } from '../../libs/server'
import { SyncRunner, watchSyncTriggers } from '../../libs/sync-runner'
import { wakeWordSchema } from '../../libs/voice/wake-words'
import { clearModuleSelections, normalizeCardSpeech, resolveModuleSelection } from '../../services/airi-card-modules'
import { createAvatarModelReference } from '../../services/avatar-model'
import { normalizeContextWindow } from '../../types/airiCard'
import { useAuthStore } from '../auth'
import { useDisplayModelsStore } from '../display-models'
import { useFeatureFlagsStore } from '../feature-flags'
import { useProfilesStore } from '../profiles'
import { useProviderConfigStore } from '../providers/config'
import { useProviderStore } from '../providers/provider'
import { useSettingsStageModel } from '../settings/stage-model'
import { useSyncPreferencesStore } from '../sync-preferences'
import { useArtistryStore } from './artistry'
import { useConsciousnessStore } from './consciousness'
import { configureAsDefaultsIfEmpty, refreshOfficialTranscriptionCatalog, unconfigureAuthenticationProviders } from './default'
import { useSpeechStore } from './speech'
import { useVisionStore } from './vision'

export type { AiriCard, AiriExtension } from '../../types/airiCard'

/**
 * Where a card stands with the account. `refused` means that the server does
 * not accept the card, for example because the account is over its storage limit.
 */
export type CardSyncState = 'synced' | 'pending' | 'refused'

/** The route of the server that stores the cards. */
const CARDS_PATH = '/api/v1/character-cards'

/** Names the sync state of the cards in the local storage. */
const SYNC_STATE_NAME = 'character-cards'

// NOTICE:
// Clients before the starter template created the built-in character on every device with this id.
// They synchronize only the parts of this card that differ from the built-in content.
// A client that sends the full card makes those clients remove the equal parts again, so this client also sends only the differences.
// Source: docs/ai/adr/2026-11-24-starter-character-template.md, "Cards from before this change".
// Removal condition: no supported client splits this card against the built-in content, and each device has sent the full card once.
const LEGACY_BUILT_IN_CARD_ID = 'default'

/** The profile setting key of the card that this device created from the starter template, with its parts at that time. */
const STARTER_SEED_SETTING_KEY = defineProfileSetting('card', 'starter-seed', { syncGroup: 'none' })
/** Cards that another device deleted, held until the recycle bin stores them. */
const HELD_CARDS_SETTING_KEY = defineProfileSetting('card', 'trash-held', { syncGroup: 'none' })

interface HeldCard {
  id: string
  card: AiriCard
  deletedAt: number
}
/** The profile setting key that records that this device created its starter card once. */
const STARTER_CREATED_SETTING_KEY = defineProfileSetting('card', 'starter-created', { syncGroup: 'none' })
/** The card that this device created from the starter template. A card whose parts still equal `fields` has no edit by the user. */
const starterSeedSchema = object({ cardId: string(), fields: record(string(), unknown()) })
type StarterSeed = InferOutput<typeof starterSeedSchema>
const starterSeedJsonSchema = pipe(string(), parseJson(), starterSeedSchema)

/**
 * The text of the built-in description in every language. A device creates the
 * built-in card once, in its language at that time. The language can change
 * later, so a stored description can come from another language than the
 * current one. None of these texts is an edit by the user.
 */
const builtInDescriptions = Object.values(localeMessages).flatMap((messages) => {
  // A translation can lack the text until Crowdin delivers it. The language then shows the English text.
  const parsed = safeParse(object({ base: object({ prompt: object({ prefix: string() }) }) }), messages)
  return parsed.success ? [parsed.output.base.prompt.prefix] : []
})

/**
 * SHA-256 of the built-in description in each language before the built-in character changed from ReLU to Iru.
 * A stored `default` card with one of these descriptions has no description edit, so `initialize` gives it the current text.
 * Each hash is of the text that `t('base.prompt.prefix')` returned. It differs from the raw message where the message has
 * literal interpolations such as `{'|'}`.
 */
const preIruBuiltInDescriptionHashes = new Set([
  '2a371f367e4330f4cec6b615ea6ea5e7d910d98dd5a14800a805f1c5d84d2ea5', // en
  '47db7cdf33e9e15f9f90f3343ee74207e840a772a7fabe4257d885f7496a7617', // es
  '1013da06f671c9e87fe5e68fbe196d53c30d3b2fcd50d8c7e90548482b9c5ae1', // fr
  '616be7ae1d5355326964f2b80bbade01b75c74738a0db1ef134e084bf93a4bf3', // ja
  '62487a8739eddca4d52e3c5be4aed3915040e49cb0c10a60905e9db4ace5d9e9', // ko
  'bf1bc35154aabe38048ad356485c451bf55d6964e7ec022c321a3d6a9244306e', // ru
  '8247a1cb7013a289a578f5e18e037f0d9bd9a38f607ddec838224769b5671aaa', // th
  '229ca59d6e5c49af637c8b870024de987645f56d02969bacb9d0b66e2267acdb', // vi
  '9df316e297f4cbac131c42eb79ab2177cd31232cb8f3229f47d9888ca80476a9', // zh-Hans
  '97cbaec5ee5ad2589a16499385ca61044c6e9f69d17adf435b14d73be6299e85', // zh-Hant
])

async function sha256Hex(text: string) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')
}

/** The members that every card needs before `newAiriCard` can normalize it. */
const synchronizedCardSchema = looseObject({ name: string(), version: string() })

const legacyModuleSelectionSchema = object({ provider: string(), model: string() })
const legacyModuleDefaultsJsonSchema = pipe(string(), parseJson(), object({
  consciousness: legacyModuleSelectionSchema,
  vision: legacyModuleSelectionSchema,
  speech: object({ provider: string(), model: string(), voice_id: string() }),
}))

/** Every device can load this Display Model, because it is bundled and not stored. */
const BUILT_IN_DISPLAY_MODEL_ID = 'preset-live2d-1'
/** Global Stage model choice that versions before PR #2458 stored outside any card. */
const LEGACY_STAGE_MODEL_SETTING_KEY = defineProfileSetting('stage', 'legacy-model', { syncGroup: 'none' })
const ACTIVE_CARD_ID_SETTING_KEY = defineProfileSetting('card', 'active-id', { syncGroup: 'none' })
/** Snapshot of the module defaults that versions before the module stores held the defaults kept apart from them. */
const LEGACY_MODULE_DEFAULTS_SETTING_KEY = defineProfileSetting('card', 'legacy-module-defaults', { syncGroup: 'none' })
const emptyAvatarModels: readonly CharacterAvatarModelReference[] = Object.freeze([])
const emptyLive2DExpressions: readonly Live2DExpressionControl[] = Object.freeze([])
const emptyLive2DMotions: readonly Live2DMotionControl[] = Object.freeze([])
const emptyLive2DModelControls: Live2DModelControls = { expressions: [], motions: [] }

/**
 * Returns the Display Model ID that a card stored before Avatar Models existed.
 *
 * Use it before `newAiriCard` normalizes the card, because normalization deletes
 * the old `modules.displayModelId` field.
 */
function legacyDisplayModelIdOf(card: AiriCard): string | undefined {
  const extension = card.extensions?.airi
  if (!extension?.modules || extension.avatarModels?.length)
    return undefined

  const value: unknown = Reflect.get(extension.modules, 'displayModelId')
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function resolveSystemPrompt(
  card: AiriCard | undefined,
  expressions: readonly Live2DExpressionControl[],
  motions: readonly Live2DMotionControl[],
): string {
  if (!card)
    return ''

  // Position-sensitive CCv3 fields are deliberately excluded until provider
  // message assembly owns their ordering and role semantics.
  const systemPromptParts = [
    card.systemPrompt,
    card.description,
    card.personality,
    card.scenario,
    card.extensions.airi.modules.artistry?.widgetInstruction,
    formatLive2DActPrompt(expressions, motions),
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0)

  return systemPromptParts.join('\n\n')
}

function readPersistedActiveCardId(): string {
  const stored = getProfileSettingValue<string>(ACTIVE_CARD_ID_SETTING_KEY)
  return typeof stored === 'string' ? stored : ''
}

/** Reads the stored starter seed. A value that another version wrote in another shape gives no seed. */
function deserializeStarterSeed(raw: unknown): StarterSeed | null {
  if (typeof raw === 'string') {
    const parsed = safeParse(starterSeedJsonSchema, raw)
    return parsed.success ? parsed.output : null
  }
  const parsed = safeParse(starterSeedSchema, raw)
  return parsed.success ? parsed.output : null
}

function persistActiveCardId(id: string): boolean {
  setProfileSettingValue(ACTIVE_CARD_ID_SETTING_KEY, id)
  return true
}

function clearPersistedActiveCardId(): boolean {
  softDeleteProfileSetting(ACTIVE_CARD_ID_SETTING_KEY)
  return true
}

export const useAiriCardStore = defineStore('airi-card', () => {
  // A watcher or an await runs outside the setup of this store. The active
  // Pinia can then be another one, so keep the Pinia that owns this store.
  const pinia = getActivePinia()
  const { t, locale } = useI18n()
  const { trackCharacterCreated } = useAnalytics()
  const authStore = useAuthStore()
  const profilesStore = useProfilesStore()
  const { userId } = storeToRefs(authStore)
  const syncPreferences = useSyncPreferencesStore()
  /** Cloud sync is a device choice, on by default. The sync section of the account settings owns it. */
  const cloudSyncEnabled = computed(() => syncPreferences.isEnabled('characters'))
  const displayModels = useDisplayModelsStore()

  const cards = useProfileCharactersRef<AiriCard>({ listenToChanges: false })
  // Only the synchronization leader writes it, so the store does not return it.
  // Another window reads its broadcast updates, so it has the record when it becomes the leader.
  const starterSeed = useProfileSetting<StarterSeed | null>(STARTER_SEED_SETTING_KEY, null, { deserialize: deserializeStarterSeed })
  /** Whether this profile created a starter card once. A data reset clears it, so a fresh start creates one again. */
  const starterCreated = useProfileSetting<boolean>(STARTER_CREATED_SETTING_KEY, false)
  const activeCardId = shallowRef(readPersistedActiveCardId())
  // The active Avatar Model is runtime state. Pinia replicates it between
  // windows, but the Character configuration remains its only durable owner.
  const selectedAvatarModelId = shallowRef<string>()
  const activeLive2DModelControls = shallowRef<Live2DModelControls>(emptyLive2DModelControls)
  // Cached Live2D controls by displayModelId so background/non-stage characters
  // still receive their ACT expression and motion instructions in system prompts.
  const live2DControlsByDisplayModelId = shallowReactive(new Map<string, Live2DModelControls>())
  const pendingLive2DControlLoads = new Map<string, Promise<Live2DModelControls>>()
  let live2DControlLoadGeneration = 0
  let initialized = false
  /** True after `initialize` applied the active card. Before that, no card owns the Stage. */
  const ready = shallowRef(false)

  let pendingAuthenticationSetup: Promise<void> | undefined

  const activeCard = computed(() => cards.value.get(activeCardId.value))
  const activeAvatarModels = computed(() => activeCard.value?.extensions.airi.avatarModels ?? emptyAvatarModels)
  const selectedAvatarModel = computed(() => activeAvatarModels.value.find(model => model.id === selectedAvatarModelId.value))
  const enabledLive2DExpressions = computed<readonly Live2DExpressionControl[]>(() => {
    const avatarModel = selectedAvatarModel.value
    if (avatarModel?.type !== 'live2d')
      return emptyLive2DExpressions

    return activeLive2DModelControls.value.expressions.filter(expression => isLive2DControlEnabled(
      avatarModel.config.controls,
      { kind: 'expression', id: expression.name },
    ))
  })
  const enabledLive2DMotions = computed<readonly Live2DMotionControl[]>(() => {
    const avatarModel = selectedAvatarModel.value
    if (avatarModel?.type !== 'live2d')
      return emptyLive2DMotions

    return activeLive2DModelControls.value.motions.filter(motion => isLive2DControlEnabled(
      avatarModel.config.controls,
      { kind: 'motion', id: motion.fileName },
    ))
  })

  function resolveDefaultAvatarModelId(card = activeCard.value) {
    const defaultAvatarModelId = card?.extensions.airi.defaultAvatarModelId
    if (!defaultAvatarModelId)
      return

    return card.extensions.airi.avatarModels.some(model => model.id === defaultAvatarModelId)
      ? defaultAvatarModelId
      : undefined
  }

  function resolveDefaultAvatarModel(card: AiriCard | undefined) {
    const defaultAvatarModelId = resolveDefaultAvatarModelId(card)
    if (!defaultAvatarModelId || !card)
      return undefined

    return card.extensions.airi.avatarModels.find(model => model.id === defaultAvatarModelId)
  }

  function useRuntimeModuleStores() {
    return {
      artistry: useArtistryStore(pinia),
      consciousness: useConsciousnessStore(pinia),
      speech: useSpeechStore(pinia),
      vision: useVisionStore(pinia),
    }
  }

  /**
   * Reads the global defaults of the modules.
   *
   * The module stores hold the defaults and nothing else. A character holds its own values on its card,
   * and {@link getModules} resolves the two. The activation of a character does not write the module stores.
   */
  function readModuleDefaults(): CardModuleDefaults {
    const { consciousness, vision, speech } = useRuntimeModuleStores()
    return {
      consciousness: { provider: consciousness.activeProvider, model: consciousness.activeModel },
      vision: { provider: vision.activeProvider, model: vision.activeModel },
      speech: { provider: speech.activeSpeechProvider, model: speech.activeSpeechModel, voice_id: speech.activeSpeechVoiceId },
    }
  }

  /** Writes the defaults. Speech goes through the leader command, so catalog invalidation precedes its saved voice. */
  async function writeModuleDefaults(modules: CardModuleDefaults) {
    const { consciousness, vision, speech } = useRuntimeModuleStores()
    // Provider changes synchronously clear dependent selections. Assign the
    // resolved model and voice afterwards, including empty values.
    consciousness.activeProvider = modules.consciousness.provider
    consciousness.activeModel = modules.consciousness.model
    // The vision store keeps a custom model name per selection. It does not clear that name when the provider changes.
    if (vision.activeProvider !== modules.vision.provider)
      vision.resetModelSelection()
    vision.activeProvider = modules.vision.provider
    vision.activeModel = modules.vision.model
    await speech.selectProviderModel(modules.speech.provider, modules.speech.model, modules.speech.voice_id)
  }

  /**
   * Updates authenticated defaults without changing any card's stored overrides.
   * The synchronization leader owns provider setup, persistence, and reapplication.
   */
  async function configureForAuthentication(authenticated: boolean) {
    await queueAuthenticationDefaults(authenticated, () => {
      // Voice discovery is owned by the speech action. It must not hold the
      // authentication queue, card edits, or logout cleanup open on network IO.
      void loadAuthenticatedSpeechVoices().catch((error) => {
        console.error('Failed to refresh authenticated speech voices:', errorMessageFrom(error))
      })
      // The official transcription catalog follows the same rule. When the server answers,
      // the defaults run again with the new state, unless the session changed meanwhile.
      const sessionVersion = authStore.sessionVersion
      void refreshOfficialTranscriptionCatalog().then(async (answered) => {
        if (answered && authStore.isAuthenticated && authStore.sessionVersion === sessionVersion)
          await queueAuthenticationDefaults(true)
      }).catch((error) => {
        console.error('Failed to refresh the official transcription catalog:', errorMessageFrom(error))
      })
    })
  }

  /** Runs authentication defaults in order with earlier auth events. `onAuthenticated` starts network work outside the queue. */
  async function queueAuthenticationDefaults(authenticated: boolean, onAuthenticated?: () => void) {
    const previous = pendingAuthenticationSetup
    const operation = (async () => {
      // A failed setup is reported to its caller. The next auth event must
      // still run, for example to remove providers after a failed login.
      if (previous)
        await previous.catch(() => {})
      await applyAuthenticationDefaults(authenticated)
      if (authenticated)
        onAuthenticated?.()
    })()
    pendingAuthenticationSetup = operation
    try {
      await operation
    }
    finally {
      if (pendingAuthenticationSetup === operation)
        pendingAuthenticationSetup = undefined
    }
  }

  /**
   * Moves the defaults of an earlier version into the module stores, one time.
   *
   * Call it in the synchronization leader before any read or write of the defaults.
   */
  async function migrateLegacyModuleDefaults() {
    // NOTICE:
    // Versions before this change kept the defaults in a `localStorage` snapshot. The module stores then held
    // the resolved selection of the active character, which can be a value of that character.
    // Without this step, the value of the active character becomes the default of every character.
    // See docs/ai/adr/2026-11-11-module-defaults-and-character-values.md, "Data of existing installations".
    // Remove this function when no supported version writes `airi-card-module-defaults`.
    //
    // Read the key at each call and keep no copy. Another window can complete the migration and remove the key.
    // A window with a copy from its start repeats the migration when it becomes the leader, and replaces
    // the defaults that the user changed after the first migration.
    // A runtime without `localStorage` has no data of an earlier version.
    const stored = getProfileSettingValue(LEGACY_MODULE_DEFAULTS_SETTING_KEY)
    if (stored == null)
      return
    // Remove the key before the write yields, so a second call in this window finds nothing.
    softDeleteProfileSetting(LEGACY_MODULE_DEFAULTS_SETTING_KEY)
    const serialized = typeof stored === 'string' ? stored : JSON.stringify(stored)
    const defaults = safeParse(legacyModuleDefaultsJsonSchema, serialized)
    // An unreadable snapshot gives no defaults to move. The module stores keep their values.
    if (defaults.success)
      await writeModuleDefaults(defaults.output)
  }

  async function applyAuthenticationDefaults(authenticated: boolean) {
    await migrateLegacyModuleDefaults()
    if (authenticated)
      await configureAsDefaultsIfEmpty()
    else
      await unconfigureAuthenticationProviders()
  }

  /** Loads the effective auth-owned voice catalog after card setup finishes. */
  async function loadAuthenticatedSpeechVoices(): Promise<void> {
    const { speech } = useRuntimeModuleStores()
    const provider = useProviderConfigStore(pinia).providers[speech.activeSpeechProvider]
    if (provider?.configuredBy !== 'authentication')
      return

    speech.ensureActiveSpeechModel()
    await speech.loadVoicesForProvider(
      speech.activeSpeechProvider,
      speech.activeSpeechModel || undefined,
    )
  }

  /**
   * `source` feeds the `character_created` analytics event: `scratch` = built in
   * the creation dialog, `import` = ccv3 JSON upload, `duplicate` = cloned
   * from an existing card (profile switcher), `template` = created from the
   * character template on a device without characters, `migration` = created
   * by an import from another AI app. Required so a new call site
   * can't silently degrade creation attribution.
   */
  const addCard = async (card: AiriCard | Card | ccv3.CharacterCardV3, source: 'scratch' | 'import' | 'duplicate' | 'template' | 'migration', displayModelId?: string, cardId?: string) => {
    // A card from the market takes the id of its item. Every other card gets a new id.
    const newCardId = cardId ?? nanoid()
    const newCard = newAiriCard(toRaw(card))
    cards.value.set(newCardId, newCard)

    if (displayModelId)
      await setCharacterDefaultAvatarModelFromDisplayModel(newCardId, displayModelId)

    // The first character of a device without characters becomes the active one, so the chat and the Stage can use it.
    if (!cards.value.has(activeCardId.value))
      await activateCard(newCardId)

    trackCharacterCreated({
      character_id: newCardId,
      character_type: 'card',
      source,
    })
    return newCardId
  }

  /**
   * Deletes a card. By default the card goes to the recycle bin of this device, and its chats and memories stay
   * hidden until the owner restores it or the recycle bin purges it. With `permanent`, nothing is kept. The undo of
   * a chat import uses it, because it removes the chats and memories of the card itself.
   */
  const removeCard = async (id: string, options?: { permanent?: boolean }) => {
    await pendingAuthenticationSetup
    const card = toRaw(cards.value.get(id))
    if (!card)
      return false
    // Keep the card before it leaves the map, so a failed write deletes nothing.
    if (!options?.permanent)
      await trashRepo.put({ kind: 'character', itemId: id, name: card.name, deletedAt: Date.now(), payload: card })
    // A device can have no character. The chat and the Stage then show that no character exists yet.
    const removed = cards.value.delete(id)
    if (!removed)
      return false
    if (starterSeed.value?.cardId === id)
      starterSeed.value = null

    // The active id is persisted independently from the card map. Reset it
    // before consumers observe a dangling runtime profile after deletion.
    if (activeCardId.value === id) {
      activeCardId.value = firstCardId()
      persistActiveCardId(activeCardId.value)
      selectedAvatarModelId.value = resolveDefaultAvatarModelId()
      await applyActiveCardSettings()
    }

    captureAnalyticsEvent('character_deleted', { character_id: id })
    return true
  }

  const updateCard = async (id: string, updates: AiriCard | Card | ccv3.CharacterCardV3, displayModelId?: string) => {
    await pendingAuthenticationSetup
    const existingCard = toRaw(cards.value.get(id))
    if (!existingCard)
      return false

    const updatedCard = {
      ...existingCard,
      ...updates,
    }

    const card = newAiriCard(updatedCard)
    cards.value.set(id, card)
    let editedAvatarModelId: string | undefined
    if (displayModelId !== undefined)
      editedAvatarModelId = await setCharacterDefaultAvatarModelFromDisplayModel(id, displayModelId)

    if (id === activeCardId.value) {
      if (displayModelId !== undefined)
        selectedAvatarModelId.value = editedAvatarModelId
      await applyActiveCardSettings()
    }

    return true
  }

  const getCard = (id: string) => {
    return cards.value.get(id)
  }

  async function ensureAvatarModel(characterId: string, displayModelId: string) {
    const card = toRaw(cards.value.get(characterId))
    if (!card)
      return

    const existing = card.extensions.airi.avatarModels.find(model => model.displayModelId === displayModelId)
    if (existing)
      return existing.id

    const displayModel = await displayModels.getDisplayModel(displayModelId)
    if (!displayModel)
      return

    const avatarModel = createAvatarModelReference(displayModelId, displayModel.format)
    cards.value.set(characterId, {
      ...card,
      extensions: {
        ...card.extensions,
        airi: {
          ...card.extensions.airi,
          avatarModels: [...card.extensions.airi.avatarModels, avatarModel],
        },
      },
    })

    return avatarModel.id
  }

  function setCharacterDefaultAvatarModel(characterId: string, avatarModelId: string | undefined) {
    const card = toRaw(cards.value.get(characterId))
    if (!card)
      return false

    const avatarModel = avatarModelId
      ? card.extensions.airi.avatarModels.find(model => model.id === avatarModelId)
      : undefined
    if (avatarModelId && !avatarModel)
      return false

    cards.value.set(characterId, {
      ...card,
      extensions: {
        ...card.extensions,
        airi: {
          ...card.extensions.airi,
          defaultAvatarModelId: avatarModelId,
        },
      },
    })

    return true
  }

  async function setCharacterDefaultAvatarModelFromDisplayModel(characterId: string, displayModelId: string) {
    const avatarModelId = displayModelId
      ? await ensureAvatarModel(characterId, displayModelId)
      : undefined
    if (displayModelId && !avatarModelId)
      return

    setCharacterDefaultAvatarModel(characterId, avatarModelId)
    return avatarModelId
  }

  async function updateLive2DControlPolicy(characterId: string, avatarModelId: string, policy: Live2DControlPolicy) {
    const card = toRaw(cards.value.get(characterId))
    if (!card)
      return false

    const avatarModelIndex = card.extensions.airi.avatarModels.findIndex(model => model.id === avatarModelId)
    const avatarModel = card.extensions.airi.avatarModels[avatarModelIndex]
    if (!avatarModel || avatarModel.type !== 'live2d')
      return false

    const avatarModels = [...card.extensions.airi.avatarModels]
    avatarModels[avatarModelIndex] = {
      ...avatarModel,
      config: {
        ...avatarModel.config,
        controls: {
          disabledExpressions: [...policy.disabledExpressions],
          disabledMotions: [...policy.disabledMotions],
        },
      },
    }
    cards.value.set(characterId, {
      ...card,
      extensions: {
        ...card.extensions,
        airi: {
          ...card.extensions.airi,
          avatarModels,
        },
      },
    })

    return true
  }

  async function setActiveCardDefaultAvatarModel(displayModelId: string | undefined) {
    await pendingAuthenticationSetup
    // A model belongs to a character. Without one, a picked model would show and then be lost.
    if (!activeCard.value)
      return false
    const avatarModelId = await setCharacterDefaultAvatarModelFromDisplayModel(activeCardId.value, displayModelId ?? '')
    if (displayModelId && !avatarModelId)
      return false

    return selectAvatarModel(avatarModelId)
  }

  /**
   * Removes the references to deleted Display Models from every Character and
   * selects an available default.
   *
   * Only the deleted IDs are removed. A synchronized card can reference a
   * Display Model that only another device stores. That reference must stay,
   * or the removal syncs to that device and deletes its link to the model.
   */
  async function removeDeletedAvatarModels(deletedDisplayModelIds: readonly string[], availableDisplayModelIds: readonly string[]) {
    const deleted = new Set(deletedDisplayModelIds)
    for (const [characterId, storedCard] of cards.value) {
      const card = toRaw(storedCard)
      const extension = card.extensions.airi
      const avatarModels = extension.avatarModels.filter(model => !deleted.has(model.displayModelId))
      if (avatarModels.length === extension.avatarModels.length)
        continue

      let defaultAvatarModelId = extension.defaultAvatarModelId
      if (defaultAvatarModelId && !avatarModels.some(model => model.id === defaultAvatarModelId)) {
        let fallback = avatarModels.find(model => model.displayModelId === BUILT_IN_DISPLAY_MODEL_ID) ?? avatarModels[0]
        if (!fallback) {
          for (const displayModelId of availableDisplayModelIds) {
            const displayModel = await displayModels.getDisplayModel(displayModelId)
            if (!displayModel)
              continue

            fallback = createAvatarModelReference(displayModel.id, displayModel.format)
            avatarModels.push(fallback)
            break
          }
        }
        defaultAvatarModelId = fallback?.id
      }

      cards.value.set(characterId, {
        ...card,
        extensions: {
          ...card.extensions,
          airi: { ...extension, avatarModels, defaultAvatarModelId },
        },
      })
    }

    if (!activeAvatarModels.value.some(model => model.id === selectedAvatarModelId.value)) {
      selectedAvatarModelId.value = resolveDefaultAvatarModelId()
      await applyActiveAvatarModel()
    }
  }

  // The display model store of each window reports the deletions that the window makes.
  // Call through the store, so the synchronized action runs in the leader.
  displayModels.onDisplayModelsDeleted(async (ids) => {
    await useAiriCardStore(pinia).removeDeletedAvatarModels(ids, displayModels.displayModels.map(model => model.id))
  })

  /** Clears matching selections from the defaults and from every card. */
  async function clearModuleProviders(modules: readonly CardProviderModule[], shouldClear: (providerId: string) => boolean) {
    await pendingAuthenticationSetup
    await migrateLegacyModuleDefaults()
    const defaults = readModuleDefaults()
    for (const [id, storedCard] of cards.value) {
      const card = toRaw(storedCard)
      const extension = card.extensions.airi
      const next = clearModuleSelections(extension.modules, modules, shouldClear, defaults)
      if (next === extension.modules)
        continue
      cards.value.set(id, { ...card, extensions: { ...card.extensions, airi: { ...extension, modules: next } } })
    }

    const nextDefaults = clearModuleSelections(defaults, modules, shouldClear)
    if (nextDefaults !== defaults)
      await writeModuleDefaults(nextDefaults)
  }

  /** Clears a deleted provider from defaults and every card. */
  async function clearProviderSelections(providerId: string) {
    await clearModuleProviders(['consciousness', 'vision', 'speech'], id => id === providerId)
  }

  /** Clears vision and speech selections whose provider lost its settings in a reset. Consciousness stays unchanged. */
  async function clearUnavailableProviderSelections() {
    const providers = useProviderStore(pinia)
    await clearModuleProviders(['vision', 'speech'], id => !providers.isProviderAvailableWithoutConfiguration(id))
  }

  function resolveAiriExtension(card: Card | ccv3.CharacterCardV3): AiriExtension {
    // Get existing extension if available
    const existingExtension = ('data' in card
      ? card.data?.extensions?.airi
      : card.extensions?.airi) as AiriExtension

    // Create default modules config
    const defaultModules = {
      consciousness: { provider: '', model: '' },
      vision: { provider: '', model: '' },
      speech: { provider: '', model: '', voice_id: '' },
      artistry: {
        enabled: false,
        provider: '',
        model: '',
        promptPrefix: '',
        widgetInstruction: DEFAULT_ARTISTRY_WIDGET_SPAWNING_PROMPT,
        spawnMode: 'bg_widget' as const,
        options: undefined,
        autonomousEnabled: false,
        autonomousThreshold: 70,
        autonomousTarget: 'assistant' as const,
      },
    } as const

    // Return default if no extension exists
    if (!existingExtension) {
      return {
        contextWindow: -1,
        avatarModels: [],
        modules: defaultModules,
        agents: {},
      }
    }

    const avatarModels = existingExtension.avatarModels
      ? [...existingExtension.avatarModels]
      : []
    const defaultAvatarModelId = existingExtension.defaultAvatarModelId
    const hasDefaultAvatarModel = avatarModels.some(model => model.id === defaultAvatarModelId)
    const existingModules = { ...existingExtension.modules }
    Reflect.deleteProperty(existingModules, 'displayModelId')

    // Fill known fields without discarding settings owned by imported extensions.
    return {
      ...existingExtension,
      contextWindow: normalizeContextWindow(existingExtension.contextWindow),
      ...(existingExtension.wakeWords === undefined ? {} : { wakeWords: parse(array(wakeWordSchema), existingExtension.wakeWords) }),
      avatarModels,
      defaultAvatarModelId: hasDefaultAvatarModel ? defaultAvatarModelId : undefined,
      modules: {
        ...existingModules,
        consciousness: {
          ...existingExtension.modules?.consciousness,
          provider: existingExtension.modules?.consciousness?.provider ?? defaultModules.consciousness.provider,
          model: existingExtension.modules?.consciousness?.model ?? defaultModules.consciousness.model,
        },
        vision: {
          ...existingExtension.modules?.vision,
          provider: existingExtension.modules?.vision?.provider ?? defaultModules.vision.provider,
          model: existingExtension.modules?.vision?.model ?? defaultModules.vision.model,
        },
        speech: normalizeCardSpeech({
          ...existingExtension.modules?.speech,
          provider: existingExtension.modules?.speech?.provider ?? defaultModules.speech.provider,
          model: existingExtension.modules?.speech?.model ?? defaultModules.speech.model,
          voice_id: existingExtension.modules?.speech?.voice_id ?? defaultModules.speech.voice_id,
          pitch: existingExtension.modules?.speech?.pitch,
          rate: existingExtension.modules?.speech?.rate,
          ssml: existingExtension.modules?.speech?.ssml,
          language: existingExtension.modules?.speech?.language,
        }),
        vrm: existingExtension.modules?.vrm,
        live2d: existingExtension.modules?.live2d,
        activeBackgroundId: existingExtension.modules?.activeBackgroundId,
        artistry: {
          ...existingExtension.modules?.artistry,
          enabled: existingExtension.modules?.artistry?.enabled ?? (existingExtension as any).artistry?.enabled ?? defaultModules.artistry.enabled,
          provider: existingExtension.modules?.artistry?.provider ?? (existingExtension as any).artistry?.provider ?? defaultModules.artistry.provider,
          model: existingExtension.modules?.artistry?.model ?? (existingExtension as any).artistry?.model ?? defaultModules.artistry.model,
          promptPrefix: existingExtension.modules?.artistry?.promptPrefix ?? (existingExtension as any).artistry?.promptPrefix ?? (existingExtension as any).artistry?.prompt_prefix ?? defaultModules.artistry.promptPrefix,
          workflowId: existingExtension.modules?.artistry?.workflowId ?? (existingExtension as any).artistry?.workflowId ?? (existingExtension as any).artistry?.remixId,
          widgetInstruction: existingExtension.modules?.artistry?.widgetInstruction ?? (existingExtension as any).artistry?.widgetInstruction ?? defaultModules.artistry.widgetInstruction,
          spawnMode: existingExtension.modules?.artistry?.spawnMode ?? (existingExtension as any).artistry?.spawnMode ?? defaultModules.artistry.spawnMode,
          options: existingExtension.modules?.artistry?.options ?? (existingExtension as any).artistry?.options ?? defaultModules.artistry.options,
          autonomousEnabled: existingExtension.modules?.artistry?.autonomousEnabled ?? (existingExtension as any).artistry?.autonomousEnabled ?? defaultModules.artistry.autonomousEnabled,
          autonomousThreshold: existingExtension.modules?.artistry?.autonomousThreshold ?? (existingExtension as any).artistry?.autonomousThreshold ?? defaultModules.artistry.autonomousThreshold,
          autonomousTarget: existingExtension.modules?.artistry?.autonomousTarget ?? (existingExtension as any).artistry?.autonomousTarget ?? defaultModules.artistry.autonomousTarget,
        },
      },
      agents: existingExtension.agents ?? {},
    }
  }

  function newAiriCard(card: Card | ccv3.CharacterCardV3): AiriCard {
    // Handle ccv3 format if needed
    if ('data' in card) {
      const ccv3Card = card as ccv3.CharacterCardV3
      return {
        name: ccv3Card.data.name,
        version: ccv3Card.data.character_version ?? '1.0.0',
        description: ccv3Card.data.description ?? '',
        creator: ccv3Card.data.creator ?? '',
        notes: ccv3Card.data.creator_notes ?? '',
        notesMultilingual: ccv3Card.data.creator_notes_multilingual,
        personality: ccv3Card.data.personality ?? '',
        scenario: ccv3Card.data.scenario ?? '',
        greetings: [
          ccv3Card.data.first_mes,
          ...(ccv3Card.data.alternate_greetings ?? []),
        ],
        greetingsGroupOnly: ccv3Card.data.group_only_greetings ?? [],
        systemPrompt: ccv3Card.data.system_prompt ?? '',
        postHistoryInstructions: ccv3Card.data.post_history_instructions ?? '',
        messageExample: ccv3Card.data.mes_example
          ? ccv3Card.data.mes_example
              .split('<START>\n')
              .filter(Boolean)
              .map(example => example.split('\n')
                .map((line) => {
                  if (line.startsWith('{{char}}:') || line.startsWith('{{user}}:'))
                    return line as `{{char}}: ${string}` | `{{user}}: ${string}`
                  throw new Error(`Invalid message example format: ${line}`)
                }))
          : [],
        tags: ccv3Card.data.tags ?? [],
        extensions: {
          ...ccv3Card.data.extensions,
          airi: resolveAiriExtension(ccv3Card),
        },
      }
    }

    return {
      ...card,
      extensions: {
        ...card.extensions,
        airi: resolveAiriExtension(card),
      },
    }
  }

  /**
   * The starter template in the current language, bundled with the app. A device
   * without cards creates its first card from it. The server can send a newer
   * template, see `refreshStarterCard`.
   *
   * Synchronization also lays the parts of the legacy built-in card over it.
   */
  const builtInCard = computed(() => newAiriCard({
    name: 'Iru',
    version: '1.0.0',
    description: t('base.prompt.prefix'),
    extensions: {
      airi: {
        // Every device ships the preset model, so this reference is part of the
        // built-in content. An unedited legacy built-in card then sends no avatar fields.
        defaultAvatarModelId: 'default-live2d-avatar-model',
        avatarModels: [{
          id: 'default-live2d-avatar-model',
          displayModelId: 'preset-live2d-1',
          type: 'live2d',
          config: {
            controls: {
              disabledExpressions: [],
              disabledMotions: [],
            },
          },
        }],
        modules: {
          consciousness: { provider: '', model: '' },
          speech: { provider: '', model: '', voice_id: '' },
          vision: { provider: '', model: '' },
        },
        agents: {},
      },
    },
  }))

  /** The built-in card in every language. Only its parts that differ from all of them are edits. */
  const builtInVariants = computed(() => {
    const current = builtInCard.value
    return [...new Set([current.description, ...builtInDescriptions])].map(description => ({ ...current, description }))
  })

  /** The card that a missing or deleted selection falls back to. */
  function firstCardId() {
    return cards.value.keys().next().value ?? ''
  }

  /**
   * Creates a card from the bundled starter template and selects it. The caller
   * applies the settings of the card. Only the synchronization leader calls it.
   */
  function seedStarterCard() {
    const cardId = nanoid()
    const card = structuredClone(toRaw(builtInCard.value))
    cards.value.set(cardId, card)
    starterSeed.value = { cardId, fields: splitCard(card) }
    starterCreated.value = true
    activeCardId.value = cardId
    persistActiveCardId(cardId)
    return cardId
  }

  /** The starter card of this device while the user has not edited it. */
  function uneditedStarterSeed() {
    const seed = starterSeed.value
    if (!seed)
      return
    const card = cards.value.get(seed.cardId)
    if (card && isEqual(splitCard(toRaw(card)), seed.fields))
      return seed

    // An edited or deleted starter card is an ordinary card. The record has no further use.
    starterSeed.value = null
  }

  /**
   * Whether the user talked to the card or it remembers anything. Deleting a card deletes its chats and its memory,
   * so a used starter card is kept as an ordinary card. The stores of chats and memory import this store, so read their
   * records directly.
   */
  async function isCardUsed(cardId: string) {
    if ((await memoryRepo.list()).some(entry => entry.persona === cardId))
      return true
    // A profile has one chat space. It holds the chats from before the sign-in and the chats of the account.
    const sessions = (await chatSessionsRepo.getIndex(PROFILE_CHAT_SCOPE_ID))?.characters[cardId]?.sessions ?? {}
    for (const sessionId of Object.keys(sessions)) {
      if ((await chatSessionsRepo.getSessionMessages(sessionId))?.some(message => message.role === 'user'))
        return true
    }
    return false
  }

  /**
   * The unedited and unused starter card, when the account already has a card on the server.
   *
   * `heldByAccount` is `true` when the account has a card with the same id: a market character that the account got,
   * or a starter card that an earlier run uploaded before it failed on another card. The run then takes the account's
   * copy in place of the local one and removes nothing, because a removal would sync back as a deletion.
   */
  async function findReplaceableStarterCard(client: DocumentSyncClient) {
    const seed = uneditedStarterSeed()
    if (!seed)
      return
    const { documents } = await client.list()
    const heldByAccount = documents.some(document => document.id === seed.cardId && document.deletedAt === null)
    if (!documents.some(document => document.deletedAt === null))
      return
    if (await isCardUsed(seed.cardId))
      return
    const cardId = uneditedStarterSeed()?.cardId
    return cardId ? { cardId, heldByAccount } : undefined
  }

  /** Removes the starter card that the cards of the account replace. The card never reached the server. */
  async function removeReplacedStarterCard(cardId: string) {
    // The user can talk to the card or it can remember something while the run waits for the server.
    // A used card stays, and the next run uploads it. Check first, so no `await` runs between the checks and the removal.
    if (await isCardUsed(cardId))
      return
    // The user can edit the card during the run. An edited card stays and the next run uploads it.
    // A card of the account that this device cannot read gives no replacement, so the starter card stays.
    if (uneditedStarterSeed()?.cardId !== cardId || cards.value.size <= 1)
      return

    cards.value.delete(cardId)
    starterSeed.value = null
    if (activeCardId.value === cardId)
      await activateCard(firstCardId())
  }

  /** The parts that the server accepted, by card id. The sync leader writes them after each run. */
  const syncedCardFields = ref<Record<string, DocumentFields>>({})

  /** Counts the starter template refreshes, so an older answer cannot replace a newer one. */
  let starterRefreshGeneration = 0

  /**
   * The character template in the current language. Online, it is the template that the market admin panel chose
   * for this language. Offline, without a cloud template, or when Cloud only has another language, it is the
   * bundled template, which follows the locale.
   *
   * A market template carries its source, and `marketCardId` is the id that the same item has when the user gets it
   * on the market. So the market default character and a later acquisition of it are one card.
   */
  async function resolveCharacterTemplate(): Promise<{ card: AiriCard, marketCardId?: string }> {
    // The market template rolls out behind a Cloud flag. Without it, no request leaves the device.
    if (!useFeatureFlagsStore(pinia).isEnabled(MARKET_CHARACTER_TEMPLATE_FLAG.key))
      return { card: builtInCard.value }
    const cloud = await fetchCloudCharacterTemplate(getCloudUrl(), locale.value)
    if (cloud && servesDeviceLanguage(cloud.locale, locale.value)) {
      const parsed = safeParse(synchronizedCardSchema, cloud.card)
      if (parsed.success) {
        const card = newAiriCard(parsed.output)
        card.extensions.airi.market = { itemId: cloud.source.itemId, version: cloud.source.version }
        return { card, marketCardId: marketCardDocumentId(cloud.source.itemId) }
      }
    }
    return { card: builtInCard.value }
  }

  /**
   * Replaces the starter card with the character template in the current language, while the user has not edited it,
   * talked to it, or let an account accept it. Then the card never changes under a user who already uses it.
   *
   * Onboarding calls it at the first start and when the user selects a language. The card store makes no request
   * itself, so it starts and works offline. A card that an account accepted keeps its content, so a synchronized card never changes with a language.
   *
   * @returns `true` when the content of the starter card changed.
   */
  async function refreshStarterCard() {
    if (!uneditedStarterSeed())
      return false

    // A language change during a request starts another refresh. Only the latest one writes the card.
    const generation = ++starterRefreshGeneration
    const { card: template, marketCardId } = await resolveCharacterTemplate()
    if (generation !== starterRefreshGeneration)
      return false

    // The user can edit the card or talk to it during the request. Read the record and the usage again after it.
    const seed = uneditedStarterSeed()
    if (!seed || await isCardUsed(seed.cardId))
      return false
    if (generation !== starterRefreshGeneration || uneditedStarterSeed()?.cardId !== seed.cardId)
      return false

    // A market template takes the id of its item, so getting the same item on the market later writes this card and
    // adds no second one. Only a card that never reached the account moves: a moved synced card would sync as a deletion.
    const cardId = marketCardId && !(seed.cardId in syncedCardFields.value) ? marketCardId : seed.cardId
    if (cardId !== seed.cardId && cards.value.has(cardId)) {
      // The account already holds the item, for example from the market website. The unused starter card goes.
      cards.value.delete(seed.cardId)
      starterSeed.value = null
      if (activeCardId.value === seed.cardId)
        await activateCard(cardId)
      return true
    }

    const fields = splitCard(toRaw(template))
    if (cardId === seed.cardId && isEqual(fields, seed.fields))
      return false

    if (cardId !== seed.cardId)
      cards.value.delete(seed.cardId)
    cards.value.set(cardId, structuredClone(toRaw(template)))
    starterSeed.value = { cardId, fields }
    if (activeCardId.value === seed.cardId) {
      // A full starter-template replacement has no user override to preserve, so apply the template default avatar.
      selectedAvatarModelId.value = undefined
      await activateCard(cardId)
    }
    return true
  }

  /**
   * Creates a character from the character template in the current language and activates it when the device has no
   * active character. A device without characters offers it, for example after the user deleted every character.
   *
   * @returns The id of the new card.
   */
  async function createCharacterFromTemplate() {
    const { card: template, marketCardId } = await resolveCharacterTemplate()
    // A market template is one card per item. A device that still holds it activates it. A copy in the recycle bin
    // comes back with its chats and memories, which stayed keyed by the same id.
    if (marketCardId && (cards.value.has(marketCardId) || await restoreCardFromTrash(marketCardId))) {
      if (!cards.value.has(activeCardId.value))
        await activateCard(marketCardId)
      return marketCardId
    }
    return addCard(structuredClone(toRaw(template)), 'template', undefined, marketCardId)
  }

  // The leader writes these after each run. Every window reads them to show the cloud state of a card.
  /** The cards that the server refused in the last run. */
  const refusedCardIds = ref<string[]>([])

  /**
   * The cloud state of each card. It is empty without an account, and empty
   * while cloud sync is off, because nothing leaves the device then. Before
   * the first run ends, every card with content to send is `pending`.
   */
  const cardSyncStates = computed(() => {
    const states: Record<string, CardSyncState> = {}
    if (userId.value === 'local' || !cloudSyncEnabled.value)
      return states

    for (const [id, card] of cards.value) {
      if (refusedCardIds.value.includes(id))
        states[id] = 'refused'
      else
        states[id] = isEqual(splitCardForSync(id, card), syncedCardFields.value[id] ?? {}) ? 'synced' : 'pending'
    }
    return states
  })

  /** The built-in content that `joinCard` lays a card's synchronized fields over. Only the legacy built-in card has one. */
  function builtInFor(id: string) {
    return id === LEGACY_BUILT_IN_CARD_ID ? builtInCard.value : undefined
  }

  /** The parts of a card that synchronization sends. The legacy built-in card sends only its parts that differ from the built-in content. */
  function splitCardForSync(id: string, card: AiriCard) {
    return splitCard(toRaw(card), id === LEGACY_BUILT_IN_CARD_ID ? builtInVariants.value : [])
  }

  /** Turns the field list of a snapshot into the keyed shape that `joinCard` reads. */
  function fieldsOfSnapshot(snapshot: DocumentSnapshot): DocumentFields {
    return Object.fromEntries(snapshot.fields.map(field => [field.key, field.value]))
  }

  /**
   * Applies the card changes of one synchronization run to this renderer.
   *
   * The function changes the cards without an `await`. The caller computes the
   * changes from the same cards in the same task, so a local edit cannot occur
   * between the comparison and this write. Only the synchronization leader
   * calls it.
   *
   * The legacy built-in card is the only card that synchronization keeps as its
   * edits alone. The parts that the changes lack come from the built-in card.
   *
   * A device always keeps one card. When the changes remove the last card, the
   * device creates a new card from the starter template.
   *
   * @returns `activeCardChanged` is `true` when the content of the selected card changed, or another device deleted it. The caller must then call `activateCard`. `rejected` lists the cards that this device cannot read, from the server or from the local side of a conflict. A rejected card keeps its local content and gets no conflict copy.
   */
  function applySynchronizedCards(changes: LocalDocumentChanges) {
    const previousActiveCardId = activeCardId.value
    const rejected = new Set<string>()
    let activeCardChanged = false

    // A card that this device cannot read must not stop the other cards, and
    // the run must not treat it as deleted.
    function readCard(id: string, fields: DocumentFields) {
      try {
        return newAiriCard(parse(synchronizedCardSchema, joinCard(fields, builtInFor(id))))
      }
      catch (error) {
        console.warn('[character-card-sync] Ignored a card that this device cannot read:', id, errorMessageFrom(error))
        rejected.add(id)
      }
    }

    // Read every card before the first write. If either side of a conflict
    // cannot be read, the card keeps its local content and its earlier sync
    // state. Each round then finds the same conflict, so a rejected card gets
    // no copy.
    const upserts = Object.entries(changes.upserts).map(([id, fields]) => ({ id, card: readCard(id, fields) }))
    const copies = changes.conflictCopies.map(({ documentId, fields }) => ({ id: documentId, card: readCard(documentId, fields) }))

    for (const { id, card } of upserts) {
      if (!card || rejected.has(id))
        continue
      cards.value.set(id, card)
      activeCardChanged ||= id === previousActiveCardId
    }

    for (const { id, card } of copies) {
      if (!card || rejected.has(id))
        continue
      cards.value.set(nanoid(), newAiriCard({ ...card, name: t('settings.pages.card.sync.conflict_copy_name', { name: card.name }) }))
    }

    for (const id of changes.removals)
      cards.value.delete(id)

    if (!cards.value.has(activeCardId.value))
      activeCardId.value = firstCardId()
    const activeCardSwitched = activeCardId.value !== previousActiveCardId
    if (activeCardSwitched)
      selectedAvatarModelId.value = undefined
    persistActiveCardId(activeCardId.value)

    return { activeCardChanged: activeCardChanged || activeCardSwitched, rejected: [...rejected] }
  }

  let syncClient: DocumentSyncClient | undefined
  /** The account that `syncedCardFields` belongs to. Only the leader sets it. */
  let syncedOwnerId: string | undefined
  const cardSyncRunner = new SyncRunner(() => runCardSynchronization(userId.value), {
    onError: error => console.error('[character-card-sync] Synchronization failed:', errorMessageFrom(error)),
  })
  onScopeDispose(() => cardSyncRunner.dispose())

  /**
   * Compares the local cards with the server and exchanges the changes. The
   * selected card is not synchronized, so each device keeps its own selection.
   *
   * A failed run sends the same changes again on the next request or retry.
   * A user without an account never sends a request.
   *
   * This synchronized action executes in the leader, one run at a time.
   */
  async function synchronizeCards() {
    await cardSyncRunner.request()
  }

  async function runCardSynchronization(ownerId: string) {
    // During a sign-in, `userId` still names the previous account while requests send the new token.
    // A run in that state can write the cards of one account into another.
    if (ownerId === 'local' || !cloudSyncEnabled.value || !authStore.isSessionVerified || !profilesStore.canSyncAccount(ownerId))
      return
    const sessionVersion = authStore.sessionVersion
    if (!await profilesStore.ensureAccountProfile(ownerId))
      return
    if (userId.value !== ownerId || authStore.sessionVersion !== sessionVersion || !profilesStore.canSyncAccount(ownerId))
      return

    await migratePreIruCard()
    // An earlier run can have failed to write the recycle bin. Its copies wait here.
    await moveHeldCardsToTrash()

    syncClient ??= createDocumentSyncClient({ serverUrl: SERVER_URL, path: CARDS_PATH, fetch: authedFetch })
    // The cloud state of the earlier account does not describe this account.
    if (syncedOwnerId !== ownerId) {
      syncedOwnerId = ownerId
      syncedCardFields.value = {}
      refusedCardIds.value = []
    }

    // The new account starts its own run. A request after the change sends its credentials.
    const isCurrent = () => userId.value === ownerId && authStore.sessionVersion === sessionVersion && profilesStore.canSyncAccount(ownerId)
    // With the account sync, the change feed keeps a mirror of the account cards, and a run reads it instead of the
    // full list.
    const client = useFeatureFlagsStore(pinia).isEnabled(ACCOUNT_SYNC_FLAG.key)
      ? createMirroredDocumentClient({ base: syncClient, feed: CHARACTER_CARDS_FEED, accountId: ownerId, store: documentMirrorRepo, isCurrent })
      : syncClient

    const storedState = await documentSyncRepo.getState(SYNC_STATE_NAME, ownerId)
    // An account that already has characters replaces the unedited starter card, so a new device does not add a
    // second copy of it. Check on each run until the account accepts the card or the device removes it: a first run
    // can save the downloaded cards and then fail, and its retry must not upload the starter card.
    const pendingStarterCardId = starterSeed.value?.cardId
    const replacedStarter = pendingStarterCardId && !storedState?.documents[pendingStarterCardId]
      ? await findReplaceableStarterCard(client)
      : undefined
    const replacedStarterCardId = replacedStarter?.cardId

    const { state, refused } = await synchronize({
      client,
      state: storedState ?? { documents: {} },
      // The new account starts its own run from the `userId` watcher.
      isCurrent,
      saveState: state => documentSyncRepo.saveState(SYNC_STATE_NAME, ownerId, state),
      // A starter card that the account replaces does not leave this device. The user can edit it while the run waits
      // for the server: an edited card is an ordinary card again and goes up, so no edit is overwritten.
      readLocal: () => Object.fromEntries([...toRaw(cards.value)].filter(([id]) => id !== replacedStarterCardId || uneditedStarterSeed()?.cardId !== id).map(([id, card]) => [id, splitCardForSync(id, card)])),
      // A card that the user deleted keeps a record with `deletedAt`. Only these cards send a deletion.
      readDeleted: () => readDeletedCharacterIds(),
      async applyLocal(changes) {
        // Another device deleted these cards. Keep this device's copy, so the owner can restore the card here too.
        // The copy is written synchronously before the removal, so no local edit lands between the comparison and the write.
        holdRemovedCards(changes.removals)
        const { activeCardChanged, rejected } = applySynchronizedCards(changes)
        if (changes.conflictCopies.length > 0)
          toast.warning(t('settings.pages.card.sync.conflict_notice'))
        if (activeCardChanged) {
          // Another device deleted the last character. `activateCard('')` does nothing, so clear the Stage here.
          if (cards.value.has(activeCardId.value))
            await activateCard(activeCardId.value)
          else
            await applyActiveCardSettings(undefined)
        }
        // The Stage follows the removal first. A failed recycle bin write below keeps the copy held for the next run,
        // and that run finds no change of the active card to apply again.
        await moveHeldCardsToTrash()
        await dropReturnedCardsFromTrash(Object.keys(changes.upserts))
        return { rejected }
      },
    })

    if (userId.value !== ownerId)
      return
    // The account's copy of a card with the same id already took the place of the starter card in this run.
    if (replacedStarter && !replacedStarter.heldByAccount)
      await removeReplacedStarterCard(replacedStarter.cardId)
    // A starter card that an account accepted belongs to that account. Another account must not replace it, because
    // its chats and memory live in that account, and the removal would sync back there as a deletion.
    if (starterSeed.value && state.documents[starterSeed.value.cardId])
      starterSeed.value = null
    // A new object changes the store even when its content is equal. The leader
    // then publishes the whole store, each follower writes a new cards Map, and
    // the deep cards watcher requests another run. Keep the objects when nothing changed.
    const syncedFields = syncedValues(state)
    if (!isEqual(syncedFields, syncedCardFields.value))
      syncedCardFields.value = syncedFields
    if (!isEqual(refused, refusedCardIds.value))
      refusedCardIds.value = refused
    if (refused.length > 0)
      console.warn('[character-card-sync] The server refused these cards. They stay on this device:', refused)
  }

  /**
   * Replaces a card's content with the content it had at a past revision.
   *
   * The restore is an ordinary edit, not a special write. The next
   * synchronization run uploads it, and a field that another device changed
   * since the restore can still conflict, the same as any other edit.
   *
   * @returns `false` when the account has no cloud history, the card has no
   * local copy to update, or the server no longer has that revision.
   */
  async function restoreCardVersion(id: string, revision: number) {
    if (userId.value === 'local' || !cloudSyncEnabled.value || !profilesStore.canSyncAccount(userId.value))
      return false

    syncClient ??= createDocumentSyncClient({ serverUrl: SERVER_URL, path: CARDS_PATH, fetch: authedFetch })
    const snapshot = await syncClient.snapshot(id, revision)
    if (!snapshot)
      return false

    await pendingAuthenticationSetup
    if (!cards.value.has(id))
      return false

    // Every card field synchronizes, so the snapshot is the whole card at that
    // revision. Replace the card instead of merging it with `updateCard`. A
    // merge keeps the fields that were added after the revision.
    const card = newAiriCard(parse(synchronizedCardSchema, joinCard(fieldsOfSnapshot(snapshot), builtInFor(id))))
    cards.value.set(id, card)
    if (id === activeCardId.value) {
      // The past revision can lack the Avatar Model that this device selected.
      if (!activeAvatarModels.value.some(model => model.id === selectedAvatarModelId.value))
        selectedAvatarModelId.value = resolveDefaultAvatarModelId()
      await applyActiveCardSettings(card)
    }
    return true
  }

  function readHeldCards(): HeldCard[] {
    const stored = getProfileSettingValue<HeldCard[]>(HELD_CARDS_SETTING_KEY)
    return Array.isArray(stored) ? stored : []
  }

  function writeHeldCards(held: HeldCard[]) {
    if (held.length)
      setProfileSettingValue(HELD_CARDS_SETTING_KEY, held)
    else
      softDeleteProfileSetting(HELD_CARDS_SETTING_KEY)
  }

  /**
   * Keeps a copy of the cards that another device deleted, before the run removes them. localStorage writes
   * synchronously, so a full storage fails the run before any card leaves this device.
   */
  function holdRemovedCards(removedIds: string[]) {
    const deletedAt = Date.now()
    const removed = removedIds.flatMap((id) => {
      const card = toRaw(cards.value.get(id))
      return card ? [{ id, card, deletedAt }] : []
    })
    if (removed.length)
      writeHeldCards([...readHeldCards(), ...removed])
  }

  /**
   * Moves the held copies to the recycle bin. A failed write keeps them held, and the next run tries again.
   * A card that came back in the meantime needs no copy.
   */
  async function moveHeldCardsToTrash() {
    const held = readHeldCards()
    if (!held.length)
      return
    for (const { id, card, deletedAt } of held) {
      if (!cards.value.has(id))
        await trashRepo.put({ kind: 'character', itemId: id, name: card.name, deletedAt, payload: card })
    }
    writeHeldCards(readHeldCards().filter(entry => !held.some(done => done.id === entry.id && done.deletedAt === entry.deletedAt)))
  }

  /** A card that came back, because another device restored it, leaves the recycle bin. Its chats and memories show again. */
  async function dropReturnedCardsFromTrash(upsertedIds: string[]) {
    for (const id of upsertedIds) {
      if (cards.value.has(id))
        await trashRepo.remove('character', id)
    }
  }

  /**
   * Brings back a card from the recycle bin of this device, with the same id. Its chats and memories show again,
   * because they stayed in their stores.
   *
   * With an account, the next synchronization run uploads the card. The server then restores its deleted record.
   *
   * @returns `false` when the recycle bin has no such card.
   */
  async function restoreCardFromTrash(id: string) {
    const item = await trashRepo.get('character', id)
    if (!item)
      return false

    if (!cards.value.has(id))
      cards.value.set(id, newAiriCard(item.payload))
    await trashRepo.remove('character', id)
    // A device without characters takes the restored card as its active character, with its settings.
    if (!cards.value.has(activeCardId.value))
      await activateCard(id)
    return true
  }

  /**
   * Lists the past revisions of a card, newest first, for a history view.
   *
   * This reads only. It does not change a card or its sync state, so every
   * window can call it directly without going through the leader.
   *
   * @returns `null` when the account has no cloud history for this card.
   */
  async function cardHistory(id: string, options?: { before?: number, limit?: number }) {
    if (userId.value === 'local' || !cloudSyncEnabled.value || !profilesStore.canSyncAccount(userId.value))
      return null

    syncClient ??= createDocumentSyncClient({ serverUrl: SERVER_URL, path: CARDS_PATH, fetch: authedFetch })
    return syncClient.history(id, options)
  }

  async function requestCardSynchronization() {
    if (userId.value === 'local' || !profilesStore.canSyncAccount(userId.value))
      return

    try {
      // The store action routes the run to the leader. A call to the local function would run in this window.
      await useAiriCardStore(pinia).synchronizeCards()
    }
    catch (error) {
      console.error('[character-card-sync] Failed to request synchronization:', errorMessageFrom(error))
    }
  }

  // Each renderer observes the synchronized identity and cards. The requests
  // go to the leader. A run that finds no difference changes nothing, so the
  // request that follows a remote change ends the sequence. Turning the
  // experimental flag on is a reason to run, because no other source fired while it was off.
  watchSyncTriggers(requestCardSynchronization, {
    sources: [userId, cloudSyncEnabled, () => authStore.isSessionVerified],
    changes: cards,
  })

  // NOTICE:
  // The stored legacy built-in card is a copy of the built-in ReLU card.
  // Give it the name and the description of Iru, except the parts that the user edited.
  // Source: https://github.com/moeru-ai/airi/pull/3287
  // Removal condition: two stable releases after the release in which every locale names Iru.
  /**
   * Runs in the leader at the end of `initialize` and before each card sync run.
   * Sync can run before `initialize`, and an unmigrated card sends `ReLU` as a name edit.
   * A second call changes nothing.
   */
  async function migratePreIruCard() {
    const description = cards.value.get(LEGACY_BUILT_IN_CARD_ID)?.description ?? ''
    const builtInDescription = preIruBuiltInDescriptionHashes.has(await sha256Hex(description))
    // A sync run can change the card during the digest. Read it again, so the write keeps that change.
    const card = toRaw(cards.value.get(LEGACY_BUILT_IN_CARD_ID))
    if (!card)
      return

    const renamed = card.name === 'ReLU'
    const describedBuiltIn = builtInDescription && (card.description ?? '') === description
    if (!renamed && !describedBuiltIn)
      return

    cards.value.set(LEGACY_BUILT_IN_CARD_ID, {
      ...card,
      name: renamed ? builtInCard.value.name : card.name,
      description: describedBuiltIn ? builtInCard.value.description : card.description,
    })
  }

  /** Applies the initial card while preserving setup context when no auth work is pending. */
  async function initialize() {
    // Awaiting undefined would leave component setup before the first runtime
    // stores bind i18n. An existing auth operation already owns those stores.
    if (pendingAuthenticationSetup)
      await pendingAuthenticationSetup
    // This synchronized action executes in the leader. Each window calls it,
    // but only the first call migrates stored data and applies the active card.
    if (initialized)
      return

    initialized = true
    // The leader must hold the module stores. A follower window sends its selections and
    // action requests to the leader, and a request for a store that the leader lacks fails.
    useRuntimeModuleStores()
    await migrateLegacyModuleDefaults()
    // NOTICE:
    // Cards saved before Avatar Models store their model in `modules.displayModelId`.
    // Normalization deletes it, so move it into an Avatar Model reference first.
    // Source: PR #2458 replaced `modules.displayModelId` with `avatarModels`.
    // Removal condition: one stable release after the first stable release with PR #2458.
    const rawDefaultCard = toRaw(cards.value.get(LEGACY_BUILT_IN_CARD_ID))
    // Only a `default` card saved before PR #2458 lacks the `avatarModels` array.
    // An explicit empty array means all Avatar Models were removed, so startup must not add the preset back.
    const legacyDefaultCardNeedsPresetBackfill = rawDefaultCard !== undefined
      && !Array.isArray(rawDefaultCard.extensions?.airi?.avatarModels)

    const legacyDisplayModelIds = new Map<string, string>()
    for (const [id, card] of cards.value) {
      const legacyDisplayModelId = legacyDisplayModelIdOf(toRaw(card))
      // The built-in card keeps its built-in reference for the bundled preset.
      // The backfill below adds it, so an unedited built-in card syncs no fields.
      if (legacyDisplayModelId && (id !== LEGACY_BUILT_IN_CARD_ID || legacyDisplayModelId !== BUILT_IN_DISPLAY_MODEL_ID))
        legacyDisplayModelIds.set(id, legacyDisplayModelId)

      const normalizedCard = newAiriCard(toRaw(card))
      cards.value.set(id, normalizedCard)
    }
    // A model that this device does not store gives no reference. The Stage then
    // asks the user to select a model.
    for (const [id, displayModelId] of legacyDisplayModelIds)
      await setCharacterDefaultAvatarModelFromDisplayModel(id, displayModelId)

    // A new device, or a device after a data reset, has no cards and never created a starter card.
    // A user who deleted every card keeps a device without characters.
    // The card exists before any request, so the device works offline. Onboarding then asks the market for the
    // template in the user's language. See `refreshStarterCard`.
    if (cards.value.size === 0 && !starterCreated.value)
      seedStarterCard()
    else if (cards.value.size > 0)
      starterCreated.value = true

    // The active id and card map are persisted separately. Older versions
    // could delete the selected card without repairing its stored id.
    if (!cards.value.has(activeCardId.value))
      activeCardId.value = firstCardId()
    persistActiveCardId(activeCardId.value)

    // NOTICE:
    // The built-in card stored before PR #2458 has no Avatar Model. Give it the
    // bundled preset when the migration above found no model for it.
    // Removal condition: the same as the migration above.
    const defaultCard = toRaw(cards.value.get(LEGACY_BUILT_IN_CARD_ID))
    if (legacyDefaultCardNeedsPresetBackfill && defaultCard && defaultCard.extensions.airi.avatarModels.length === 0) {
      cards.value.set(LEGACY_BUILT_IN_CARD_ID, {
        ...defaultCard,
        extensions: {
          ...defaultCard.extensions,
          airi: {
            ...defaultCard.extensions.airi,
            defaultAvatarModelId: builtInCard.value.extensions.airi.defaultAvatarModelId,
            avatarModels: structuredClone(toRaw(builtInCard.value.extensions.airi.avatarModels)),
          },
        },
      })
    }

    // NOTICE:
    // Up to v0.12.0-beta.5 the Stage model was also stored in `settings/stage/model`.
    // PR #2458 stopped reading it, so an upgrade showed the bundled preset.
    // Move it once, only into a card that shows the bundled preset.
    // Removal condition: the same as the migration above.
    const legacyStageModelId = getProfileSettingValue<string>(LEGACY_STAGE_MODEL_SETTING_KEY)
    if (legacyStageModelId) {
      const card = toRaw(cards.value.get(activeCardId.value))
      const cardDefaultAvatarModelId = card?.extensions.airi.defaultAvatarModelId
      const cardDisplayModelId = card?.extensions.airi.avatarModels.find(model => model.id === cardDefaultAvatarModelId)?.displayModelId
      if (legacyStageModelId !== BUILT_IN_DISPLAY_MODEL_ID && (!cardDisplayModelId || cardDisplayModelId === BUILT_IN_DISPLAY_MODEL_ID))
        await setCharacterDefaultAvatarModelFromDisplayModel(activeCardId.value, legacyStageModelId)
      // A model that this device does not store gives no reference, as above.
      // Remove the key in all cases, so that the migration runs only once.
      softDeleteProfileSetting(LEGACY_STAGE_MODEL_SETTING_KEY)
    }

    if (!activeAvatarModels.value.some(model => model.id === selectedAvatarModelId.value))
      selectedAvatarModelId.value = resolveDefaultAvatarModelId()

    await applyActiveCardSettings()

    await migratePreIruCard()

    ready.value = true
  }

  /**
   * Selects a card and applies its module settings in the synchronization
   * leader. Replicated state snapshots never invoke this command.
   */
  async function activateCard(id: string) {
    await pendingAuthenticationSetup
    if (!cards.value.has(id))
      return false

    const sameCard = activeCardId.value === id
    activeCardId.value = id
    persistActiveCardId(id)
    if (!sameCard || !activeAvatarModels.value.some(model => model.id === selectedAvatarModelId.value))
      selectedAvatarModelId.value = resolveDefaultAvatarModelId()
    await applyActiveCardSettings()
    return true
  }

  async function selectAvatarModel(id: string | undefined) {
    if (id && !activeAvatarModels.value.some(model => model.id === id))
      return false

    selectedAvatarModelId.value = id
    await applyActiveAvatarModel()
    return true
  }

  async function applyActiveAvatarModel() {
    // The stage model store loads the model, downloads it from the account when needed, and
    // reports a model that this device cannot load. The card keeps its reference in every case,
    // so a synchronized card still shows its model on the device that stores it.
    useSettingsStageModel(pinia).stageModelSelected = selectedAvatarModel.value?.displayModelId ?? ''
    await loadActiveLive2DModelControls()
  }

  async function inspectAndCacheLive2DControls(displayModelId: string): Promise<Live2DModelControls> {
    const cached = live2DControlsByDisplayModelId.get(displayModelId)
    if (cached)
      return cached

    const inFlight = pendingLive2DControlLoads.get(displayModelId)
    if (inFlight)
      return inFlight

    const task = (async () => {
      try {
        const displayModel = await displayModels.getDisplayModel(displayModelId)
        if (!displayModel)
          return emptyLive2DModelControls

        let archive: Blob
        if (displayModel.type === 'file') {
          archive = displayModel.file
        }
        else {
          const response = await fetch(displayModel.url)
          if (!response.ok)
            throw new Error(`Failed to load the Live2D archive (${response.status} ${response.statusText}).`)
          archive = await response.blob()
        }

        const controls = await inspectLive2DModelControls(archive)
        live2DControlsByDisplayModelId.set(displayModelId, controls)
        return controls
      }
      catch (error) {
        console.warn('[AiriCard] Failed to inspect Live2D controls.', errorMessageFrom(error))
        return emptyLive2DModelControls
      }
      finally {
        pendingLive2DControlLoads.delete(displayModelId)
      }
    })()

    pendingLive2DControlLoads.set(displayModelId, task)
    return task
  }

  async function loadActiveLive2DModelControls() {
    const generation = ++live2DControlLoadGeneration
    activeLive2DModelControls.value = emptyLive2DModelControls

    const avatarModel = selectedAvatarModel.value
    if (avatarModel?.type !== 'live2d')
      return

    const controls = await inspectAndCacheLive2DControls(avatarModel.displayModelId)
    if (generation === live2DControlLoadGeneration)
      activeLive2DModelControls.value = controls
  }

  /**
   * Ensures Live2D controls are inspected and cached for the named character's
   * avatar model so non-stage turns (for example wake word, Discord, or another
   * window) still receive ACT expression and motion instructions.
   */
  async function ensureLive2DModelControlsForCharacter(characterId: string) {
    const card = cards.value.get(characterId)
    const avatarModel = characterId === activeCardId.value
      ? selectedAvatarModel.value
      : resolveDefaultAvatarModel(card)
    if (avatarModel?.type !== 'live2d')
      return

    const controls = await inspectAndCacheLive2DControls(avatarModel.displayModelId)
    if (characterId === activeCardId.value && selectedAvatarModel.value?.id === avatarModel.id)
      activeLive2DModelControls.value = controls
  }

  /**
   * Resolves the modules of the named character without changing the character selected by any window.
   *
   * Each module resolves when the caller reads it, and reads only its own module store.
   * A chat turn reads `consciousness` in a window that has no speech store, and the speech store needs a component setup to start.
   */
  function getModules(characterId: string): CardModuleDefaults {
    const card = cards.value.get(characterId)
    if (!card)
      throw new Error('The session character is unavailable')
    const modules = card.extensions.airi.modules
    return {
      get consciousness() {
        const store = useConsciousnessStore(pinia)
        return resolveChatModule(modules.consciousness, { provider: store.activeProvider, model: store.activeModel })
      },
      get vision() {
        const store = useVisionStore(pinia)
        return resolveChatModule(modules.vision, { provider: store.activeProvider, model: store.activeModel })
      },
      get speech() {
        const store = useSpeechStore(pinia)
        return resolveSpeechModule(modules.speech, { provider: store.activeSpeechProvider, model: store.activeSpeechModel, voice_id: store.activeSpeechVoiceId })
      },
    }
  }

  /** Logout disables authenticated providers without deleting card choices. Such a provider resolves to no selection. */
  function isSignedOutProvider(providerId: string) {
    const provider = useProviderConfigStore(pinia).providers[providerId]
    return provider?.configuredBy === 'authentication' && provider.status === 'unconfigured'
  }

  function resolveChatModule(own: CardModuleDefaults['consciousness'], fallback: CardModuleDefaults['consciousness']): CardModuleDefaults['consciousness'] {
    const selection = resolveModuleSelection(own, fallback)
    return isSignedOutProvider(selection.provider) ? { provider: '', model: '' } : selection
  }

  function resolveSpeechModule(own: AiriExtension['modules']['speech'], fallback: CardModuleDefaults['speech']): CardModuleDefaults['speech'] {
    const selection = resolveModuleSelection(own, fallback)
    if (isSignedOutProvider(selection.provider))
      return { provider: 'speech-noop', model: '', voice_id: '' }

    // A voice belongs to one provider and model, so the default voice applies only to the default provider and model.
    const inheritsVoice = selection.provider === fallback.provider && selection.model === fallback.model
    return { ...selection, voice_id: own.voice_id || (inheritsVoice ? fallback.voice_id : '') }
  }

  function resolveModules(modules: AiriExtension['modules'], defaults: CardModuleDefaults): CardModuleDefaults {
    return {
      consciousness: resolveChatModule(modules.consciousness, defaults.consciousness),
      vision: resolveChatModule(modules.vision, defaults.vision),
      speech: resolveSpeechModule(modules.speech, defaults.speech),
    }
  }

  /**
   * The module selections of every character, resolved against the defaults, by character id.
   * A chat session resolves its own character through `getModules`, so a provider can be in use without the active card.
   * The settings home reads it to find the providers in use, and the characters that cannot speak.
   */
  const characterModules = computed<ReadonlyMap<string, CardModuleDefaults>>(() => {
    const defaults = readModuleDefaults()
    return new Map([...cards.value].map(([id, card]) => [id, resolveModules(card.extensions.airi.modules, defaults)]))
  })

  function getSystemPrompt(characterId: string) {
    const card = cards.value.get(characterId)
    if (!card)
      return resolveSystemPrompt(undefined, emptyLive2DExpressions, emptyLive2DMotions)

    if (characterId === activeCardId.value)
      return resolveSystemPrompt(card, enabledLive2DExpressions.value, enabledLive2DMotions.value)

    const avatarModel = resolveDefaultAvatarModel(card)
    if (avatarModel?.type !== 'live2d')
      return resolveSystemPrompt(card, emptyLive2DExpressions, emptyLive2DMotions)

    const controls = live2DControlsByDisplayModelId.get(avatarModel.displayModelId)
    if (!controls)
      return resolveSystemPrompt(card, emptyLive2DExpressions, emptyLive2DMotions)

    const expressions = controls.expressions.filter(expression => isLive2DControlEnabled(
      avatarModel.config.controls,
      { kind: 'expression', id: expression.name },
    ))
    const motions = controls.motions.filter(motion => isLive2DControlEnabled(
      avatarModel.config.controls,
      { kind: 'motion', id: motion.fileName },
    ))
    return resolveSystemPrompt(card, expressions, motions)
  }

  /**
   * Applies the parts of the active card that a window-wide store still holds: the display model and artistry.
   * It does not write the consciousness, vision, and speech stores. They hold the global defaults.
   */
  async function applyActiveCardSettings(newCard = activeCard.value) {
    const artistry = useArtistryStore(pinia)

    artistry.resetToGlobal()

    // Without a character, the Stage shows no model. A model from a deleted character must not stay.
    if (!newCard) {
      selectedAvatarModelId.value = undefined
      await applyActiveAvatarModel()
      return
    }

    // TODO: Minecraft Agent, etc
    const extension = resolveAiriExtension(newCard)
    if (!extension)
      return

    await applyActiveAvatarModel()

    if (extension.modules?.artistry) {
      const selection = resolveModuleSelection({
        provider: extension.modules.artistry.provider ?? '',
        model: extension.modules.artistry.model ?? '',
      }, { provider: artistry.globalProvider, model: artistry.globalModel })
      artistry.activeProvider = selection.provider
      artistry.activeModel = selection.model
      if (selection.provider !== artistry.globalProvider)
        artistry.providerOptions = undefined
      if (extension.modules.artistry.promptPrefix)
        artistry.defaultPromptPrefix = extension.modules.artistry.promptPrefix
      if (extension.modules.artistry.options)
        artistry.providerOptions = extension.modules.artistry.options
    }
  }

  function resetState() {
    initialized = false
    ready.value = false
    softDeleteProfileSetting(LEGACY_MODULE_DEFAULTS_SETTING_KEY)
    cards.reset()
    activeCardId.value = ''
    selectedAvatarModelId.value = undefined
    activeLive2DModelControls.value = emptyLive2DModelControls
    live2DControlsByDisplayModelId.clear()
    pendingLive2DControlLoads.clear()
    clearPersistedActiveCardId()
    starterSeed.value = null
    softDeleteProfileSetting(HELD_CARDS_SETTING_KEY)
    // A data reset starts the profile over, so the next start creates the first character again.
    starterCreated.value = false
  }

  return {
    cards,
    /** The global defaults of the modules, read from the module stores. */
    moduleDefaults: computed(readModuleDefaults),
    characterModules,
    activeCard,
    activeCardId,
    builtInCard,
    // A setup store replicates only the refs that it returns, so these two must be part of the result.
    syncedCardFields,
    refusedCardIds,
    cardSyncStates,
    cloudSyncEnabled,
    applySynchronizedCards,
    synchronizeCards,
    ready,
    selectedAvatarModel,
    selectedAvatarModelId,
    activeLive2DModelControls,
    addCard,
    removeCard,
    updateCard,
    restoreCardVersion,
    restoreCardFromTrash,
    refreshStarterCard,
    createCharacterFromTemplate,
    cardHistory,
    setActiveCardDefaultAvatarModel,
    removeDeletedAvatarModels,
    getCard,
    getModules,
    getSystemPrompt,
    ensureLive2DModelControlsForCharacter,
    resetState,
    selectAvatarModel,
    updateLive2DControlPolicy,
    initialize,
    activateCard,
    configureForAuthentication,
    clearProviderSelections,
    clearUnavailableProviderSelections,

    systemPrompt: computed(() => resolveSystemPrompt(
      activeCard.value,
      enabledLive2DExpressions.value,
      enabledLive2DMotions.value,
    )),
  }
}, {
  synced: {
    actions: [
      'activateCard',
      'addCard',
      'initialize',
      'configureForAuthentication',
      'clearProviderSelections',
      'clearUnavailableProviderSelections',
      'removeCard',
      'selectAvatarModel',
      'setActiveCardDefaultAvatarModel',
      'removeDeletedAvatarModels',
      'updateCard',
      'restoreCardVersion',
      'restoreCardFromTrash',
      'refreshStarterCard',
      'createCharacterFromTemplate',
      'synchronizeCards',
      'updateLive2DControlPolicy',
    ],
    state: true,
  },
})
