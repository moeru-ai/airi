import { SHERPAW_TRANSCRIPTION_PROVIDER_ID } from '@proj-airi/provider-inference'
import { isCustomProvidersDisabled } from '@proj-airi/stage-shared'

import { OFFICIAL_CHAT_PROVIDER_ID, OFFICIAL_SPEECH_PROVIDER_ID, OFFICIAL_VISION_PROVIDER_ID } from './providers/official/constants'

const managedDefinitions = new Set<string>([
  OFFICIAL_CHAT_PROVIDER_ID,
  OFFICIAL_SPEECH_PROVIDER_ID,
  SHERPAW_TRANSCRIPTION_PROVIDER_ID,
  'speech-noop',
])

/** Steam exposes only the bundled recognizer, silence and the services that AIRI manages. */
export function allowsProviderDefinition(id: string): boolean {
  return !isCustomProvidersDisabled() || managedDefinitions.has(id)
}

/** Vision reuses the chat definition. A saved custom instance must not borrow a managed identity. */
export function allowsProviderInstance(id: string, definitionId: string): boolean {
  if (!isCustomProvidersDisabled())
    return true
  if (id === OFFICIAL_VISION_PROVIDER_ID)
    return definitionId === OFFICIAL_CHAT_PROVIDER_ID
  return id === definitionId && managedDefinitions.has(id)
}
