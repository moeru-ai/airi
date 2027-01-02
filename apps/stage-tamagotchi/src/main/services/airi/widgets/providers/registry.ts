import type { ArtistryProvider } from './base'

import { ComfyUIProvider } from './comfyui'
import { NanoBananaProvider } from './nanobanana'
import { OpenAIImageProvider } from './openai-image'
import { ReplicateProvider } from './replicate'

const providers = new Map<string, ArtistryProvider | (() => ArtistryProvider)>([
  ['comfyui', new ComfyUIProvider()],
  ['replicate', new ReplicateProvider()],
  ['nanobanana', new NanoBananaProvider()],
  // Concurrent OpenAI requests must keep separate credentials and endpoints across awaits.
  ['openai-image', () => new OpenAIImageProvider()],
])

/** Unknown IDs return undefined. Initialization errors propagate to the caller's retry handler. */
export async function resolveArtistryProvider(id: string, globals: Record<string, unknown>) {
  const entry = providers.get(id)
  if (!entry)
    return undefined

  const provider = typeof entry === 'function' ? entry() : entry
  await provider.initialize?.(globals)
  return provider
}
