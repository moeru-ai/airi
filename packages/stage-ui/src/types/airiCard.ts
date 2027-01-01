import type { Card } from '@proj-airi/ccc'
import type { MarketCardSource } from '@proj-airi/server-sdk-shared/v2'

import type { WakeWord } from '../libs/voice/wake-words'
import type { CharacterAvatarModelReference } from './avatar-model'

/**
 * AIRI-specific runtime configuration embedded in a character card.
 *
 * The extension is persisted with the card. Editor surfaces must preserve
 * fields they do not own so independent runtime modules can evolve without
 * losing each other's configuration.
 */
export interface AiriExtension {
  /**
   * Conversation turn limit, including the current input's turn. Each turn contains a user group and its assistant/tool group.
   * Missing or `-1` keeps all history. `0` sends only current input. System messages are exempt.
   */
  contextWindow?: number

  wakeWords?: WakeWord[]

  /** Character-owned references to stored display-model resources. */
  avatarModels: CharacterAvatarModelReference[]

  /** Avatar Model that the Character selects when it becomes active. */
  defaultAvatarModelId?: string

  modules: {
    consciousness: {
      provider: string
      model: string
    }

    vision: {
      provider: string
      model: string
    }

    speech: {
      provider: string
      model: string
      voice_id: string

      pitch?: number
      rate?: number
      ssml?: boolean
      language?: string
    }

    vrm?: {
      source?: 'file' | 'url'
      file?: string
      url?: string
    }

    live2d?: {
      source?: 'file' | 'url'
      file?: string
      url?: string
    }

    activeBackgroundId?: string

    artistry?: {
      enabled?: boolean
      provider?: string
      model?: string
      promptPrefix?: string
      workflowId?: string
      widgetInstruction?: string
      spawnMode?: 'bg' | 'widget' | 'inline' | 'bg_widget'
      options?: Record<string, unknown>
      autonomousEnabled?: boolean
      autonomousThreshold?: number
      autonomousTarget?: 'user' | 'assistant'
    }
  }

  agents: Record<string, {
    prompt: string
    enabled?: boolean
  }>

  /**
   * Where the character came from on the market. The server writes it when the user gets the item, and a device
   * writes it when it starts from the market default character. Read it through `marketSourceOf`, which checks the shape.
   */
  market?: MarketCardSource
}

/**
 * Normalizes a character card context window.
 *
 * @example
 * normalizeContextWindow(undefined)
 * // => -1
 */
export function normalizeContextWindow(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value) && value >= -1
    ? value
    : -1
}

/** Character card normalized with the AIRI extension required by the runtime. */
export interface AiriCard extends Card {
  extensions: {
    airi: AiriExtension
  } & Card['extensions']
}
