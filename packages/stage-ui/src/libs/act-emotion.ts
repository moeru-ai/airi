import type { Emotion, EmotionPayload } from '../constants/emotions'

import { normalizeLlmMarkerEscapes } from '@proj-airi/core-agent'

import { EMOTION_VALUES } from '../constants/emotions'

const ACT_EMOTION_PATTERN = /<\|\s*ACT\s+(\{[\s\S]*?\})\s*\|>/gi

function normalizeEmotionName(value: string): Emotion | null {
  const normalized = value.trim().toLowerCase()
  return EMOTION_VALUES.includes(normalized as Emotion) ? normalized as Emotion : null
}

function normalizeIntensity(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value))
    return 1
  return Math.min(1, Math.max(0, value))
}

/**
 * Reads every ACT emotion token of a reply, in text order. It uses the same name and intensity rules as
 * `useEmotionsMessageQueue`: an unknown name or invalid JSON is skipped, and a missing intensity is 1.
 */
export function extractActEmotions(content: string): EmotionPayload[] {
  const emotions: EmotionPayload[] = []
  for (const match of normalizeLlmMarkerEscapes(content).matchAll(ACT_EMOTION_PATTERN)) {
    try {
      const payload = JSON.parse(match[1]) as { emotion?: unknown }
      const emotion = payload?.emotion
      if (typeof emotion === 'string') {
        const name = normalizeEmotionName(emotion)
        if (name)
          emotions.push({ name, intensity: 1 })
      }
      else if (emotion && typeof emotion === 'object' && !Array.isArray(emotion)) {
        const candidate = emotion as { name?: unknown, intensity?: unknown }
        if (typeof candidate.name === 'string') {
          const name = normalizeEmotionName(candidate.name)
          if (name)
            emotions.push({ name, intensity: normalizeIntensity(candidate.intensity) })
        }
      }
    }
    catch {
      // The reply can contain a marker that is not a valid ACT payload. It carries no emotion to record.
    }
  }
  return emotions
}
