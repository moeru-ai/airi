import type { ArtistryGlobals } from '@proj-airi/stage-shared'

import type { CardModuleDefaults } from '../../services/airi-card-modules'
import type { AiriCard } from '../modules/airi-card'

import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'
import { cloneDeep } from 'es-toolkit'
import { getActivePinia } from 'pinia'

import { resolveModuleSelection } from '../../services/airi-card-modules'
import { useChatSessionStore } from '../chat/session-store'
import { useAiriCardStore } from '../modules/airi-card'
import { disabledArtistryConfig, useArtistryStore } from '../modules/artistry'
import { useConsciousnessStore } from '../modules/consciousness'
import { useConsciousnessSettingsStore } from '../modules/consciousness-settings'
import { useSpeechStore } from '../modules/speech'
import { useVisionStore } from '../modules/vision'

export interface ResolvedCharacterConsciousnessConfig {
  provider: string
  model: string
  temperature: number | undefined
  topP: number | undefined
  reasoning: boolean
  temperatureEnabled: boolean
  topPEnabled: boolean
}

export interface ResolvedCharacterSpeechConfig {
  provider: string
  model: string
  voice_id: string
  pitch?: number
  rate?: number
}

export interface ResolvedCharacterArtistryConfig {
  provider: string
  model: string
  promptPrefix: string
  options?: Record<string, unknown>
  globals: ArtistryGlobals
  autonomousEnabled: boolean
  autonomousTarget: 'user' | 'assistant'
  autonomousThreshold: number
  spawnMode: 'inline' | 'widget' | 'bg' | 'bg_widget'
}

/**
 * Complete runtime configuration resolved for one character.
 *
 * Module properties are lazy getters so a caller in a window without a speech
 * store never instantiates it while reading consciousness or artistry settings.
 */
export interface CharacterRuntimeConfig {
  readonly characterId: string
  readonly card: AiriCard
  readonly consciousness: ResolvedCharacterConsciousnessConfig
  readonly vision: CardModuleDefaults['vision']
  readonly speech: ResolvedCharacterSpeechConfig
  readonly artistry: ResolvedCharacterArtistryConfig
  readonly systemPrompt: string
}

/** Account-level default configuration for background flows that have no character or session. */
export interface AccountDefaultRuntimeConfig {
  readonly consciousness: ResolvedCharacterConsciousnessConfig
  readonly vision: CardModuleDefaults['vision']
  readonly speech: CardModuleDefaults['speech']
  readonly artistry: ResolvedCharacterArtistryConfig
}

/**
 * Single runtime entry point for resolving character and account settings.
 *
 * Runtime paths must resolve settings for the conversation's character through
 * this helper instead of reading `activeCardId` or global module stores directly.
 */
export function useCharacterRuntimeConfig() {
  const pinia = getActivePinia()

  function resolveConsciousnessParams() {
    const consciousnessStore = useConsciousnessStore(pinia)
    const consciousnessSettings = useConsciousnessSettingsStore(pinia)
    return {
      temperature: consciousnessStore.activeTemperature,
      topP: consciousnessStore.activeTopP,
      reasoning: consciousnessSettings.reasoning,
      temperatureEnabled: consciousnessSettings.temperatureEnabled,
      topPEnabled: consciousnessSettings.topPEnabled,
    }
  }

  function resolveArtistryForCard(card?: AiriCard): ResolvedCharacterArtistryConfig {
    if (isCustomProvidersDisabled()) {
      return {
        ...disabledArtistryConfig(),
        autonomousEnabled: false,
        autonomousTarget: 'user',
        autonomousThreshold: 70,
        spawnMode: 'inline',
      }
    }
    const artistryStore = useArtistryStore(pinia)
    const cardArtistry = card?.extensions?.airi?.modules?.artistry
    // Resolve against the global defaults, never against transient `active*` fields
    // that another character's activation could have overwritten.
    const selection = resolveModuleSelection(
      {
        provider: cardArtistry?.provider ?? '',
        model: cardArtistry?.model ?? '',
      },
      {
        provider: artistryStore.globalProvider,
        model: artistryStore.globalModel,
      },
    )

    const optionsSource = cardArtistry?.options
      ?? (selection.provider === artistryStore.globalProvider ? artistryStore.globalProviderOptions : undefined)

    return {
      provider: selection.provider,
      model: selection.model,
      promptPrefix: cardArtistry?.promptPrefix || artistryStore.globalPromptPrefix || '',
      options: optionsSource ? cloneDeep(optionsSource) : undefined,
      globals: cloneDeep(artistryStore.artistryGlobals),
      autonomousEnabled: cardArtistry?.autonomousEnabled ?? false,
      autonomousTarget: cardArtistry?.autonomousTarget ?? 'user',
      autonomousThreshold: cardArtistry?.autonomousThreshold ?? 70,
      spawnMode: cardArtistry?.spawnMode ?? 'inline',
    }
  }

  /** Resolves all runtime settings for an explicit character id, or `undefined` when unavailable. */
  function resolveForCharacter(characterId: string | undefined): CharacterRuntimeConfig | undefined {
    if (!characterId)
      return undefined

    const cardStore = useAiriCardStore(pinia)
    const card = cardStore.getCard(characterId)
    if (!card)
      return undefined

    return {
      characterId,
      card,
      get consciousness(): ResolvedCharacterConsciousnessConfig {
        const selection = cardStore.getModules(characterId).consciousness
        return {
          provider: selection.provider,
          model: selection.model,
          ...resolveConsciousnessParams(),
        }
      },
      get vision(): CardModuleDefaults['vision'] {
        return cardStore.getModules(characterId).vision
      },
      get speech(): ResolvedCharacterSpeechConfig {
        const selection = cardStore.getModules(characterId).speech
        const cardSpeech = card.extensions.airi.modules.speech
        return {
          ...selection,
          pitch: cardSpeech.pitch,
          rate: cardSpeech.rate,
        }
      },
      get artistry(): ResolvedCharacterArtistryConfig {
        return resolveArtistryForCard(card)
      },
      get systemPrompt(): string {
        return cardStore.getSystemPrompt(characterId)
      },
    }
  }

  /** Resolves the runtime settings for the character that owns the given conversation. */
  function resolveForSession(sessionId: string | undefined): CharacterRuntimeConfig | undefined {
    if (!sessionId)
      return undefined

    const chatSession = useChatSessionStore(pinia)
    const [characterId] = chatSession.characterMembersOf(sessionId)
    return resolveForCharacter(characterId)
  }

  /**
   * Resolves the runtime settings for the character currently displayed on the desktop stage.
   * Use only for stage-level notifications or previews that have no target session or character.
   */
  function resolveStageCharacter(): CharacterRuntimeConfig | undefined {
    const cardStore = useAiriCardStore(pinia)
    return resolveForCharacter(cardStore.activeCardId)
  }

  /** Resolves account-level defaults for background tasks that belong to no character. */
  function resolveAccountDefaults(): AccountDefaultRuntimeConfig {
    return {
      get consciousness(): ResolvedCharacterConsciousnessConfig {
        const consciousnessStore = useConsciousnessStore(pinia)
        return {
          provider: consciousnessStore.activeProvider,
          model: consciousnessStore.activeModel,
          ...resolveConsciousnessParams(),
        }
      },
      get vision(): CardModuleDefaults['vision'] {
        const visionStore = useVisionStore(pinia)
        return {
          provider: visionStore.activeProvider,
          model: visionStore.activeModel,
        }
      },
      get speech(): CardModuleDefaults['speech'] {
        const speechStore = useSpeechStore(pinia)
        return {
          provider: speechStore.activeSpeechProvider,
          model: speechStore.activeSpeechModel,
          voice_id: speechStore.activeSpeechVoiceId,
        }
      },
      get artistry(): ResolvedCharacterArtistryConfig {
        return resolveArtistryForCard(undefined)
      },
    }
  }

  return {
    resolveForCharacter,
    resolveForSession,
    resolveStageCharacter,
    resolveAccountDefaults,
  }
}
