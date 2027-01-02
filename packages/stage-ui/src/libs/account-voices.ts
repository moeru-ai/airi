import type { MarketSource, VoiceConfig, VoiceSample } from '@proj-airi/server-sdk-shared/v2'

import type { RemoteDocument } from './document-sync'

import { MARKET_SOURCE_KEY, MarketSourceSchema, VoiceConfigSchema, voiceDocumentFields, VoiceSampleSchema } from '@proj-airi/server-sdk-shared/v2'
import { array, safeParse, string } from 'valibot'

/** A voice of the account. The market is its only source, so it always has `market`. */
export interface AccountVoice {
  id: string
  revision: number
  name: string
  voice: VoiceConfig
  /** The samples to listen to. */
  samples: VoiceSample[]
  market?: MarketSource
}

const SamplesSchema = array(VoiceSampleSchema)

/**
 * Reads one voice document of the account mirror.
 *
 * @returns `undefined` for a deleted document, or one without a valid `/voice` field.
 */
export function voiceOfDocument(document: RemoteDocument): AccountVoice | undefined {
  if (document.deletedAt)
    return undefined
  const fields = Object.fromEntries(document.fields.map(field => [field.key, field.value]))
  const voice = safeParse(VoiceConfigSchema, fields[voiceDocumentFields.voice])
  if (!voice.success)
    return undefined
  const name = safeParse(string(), fields[voiceDocumentFields.name])
  const samples = safeParse(SamplesSchema, fields[voiceDocumentFields.samples])
  const market = safeParse(MarketSourceSchema, fields[MARKET_SOURCE_KEY])
  return {
    id: document.id,
    revision: document.revision,
    name: name.success ? name.output : voice.output.voiceId,
    voice: voice.output,
    samples: samples.success ? samples.output : [],
    market: market.success ? market.output : undefined,
  }
}

/** The live voices of the mirror, by name. */
export function voicesOfDocuments(documents: Iterable<RemoteDocument>) {
  return [...documents].flatMap(document => voiceOfDocument(document) ?? []).sort((a, b) => a.name.localeCompare(b.name))
}
