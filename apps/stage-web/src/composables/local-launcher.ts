import type { SpeechProvider } from '@xsai-ext/providers/utils'

import { useTextGeneration } from '@proj-airi/stage-ui/composables/text-generation'
import { useAiriCardStore } from '@proj-airi/stage-ui/stores/modules/airi-card'
import { useSpeechStore } from '@proj-airi/stage-ui/stores/modules/speech'
import { useProviderConfigStore } from '@proj-airi/stage-ui/stores/providers/config'
import { useProviderStore } from '@proj-airi/stage-ui/stores/providers/provider'
import { parse } from 'valibot'

import { profileSchema } from '../../../../server/dev/launcher/src/contracts'

/**
 * Applies the loopback launcher's profile after normal startup. Only an explicitly enabled development iframe can use it.
 * The session is a one-run capability. Failed configuration or inference never confirms readiness.
 */
export function useLocalLauncher() {
  const cards = useAiriCardStore()
  const configs = useProviderConfigStore()
  const providers = useProviderStore()
  const speech = useSpeechStore()
  const text = useTextGeneration()

  return async () => {
    const session = new URL(location.href).searchParams.get('local-launcher')
    if (!import.meta.env.DEV || import.meta.env.VITE_LOCAL_LAUNCHER !== 'true'
      || location.origin !== 'http://127.0.0.1:5173' || window.parent === window
      || !session || !/^[a-f0-9]{48}$/.test(session)) {
      return
    }

    const headers = { 'X-Launcher-Session': session, 'Content-Type': 'application/json' }
    let phase: 'configuration' | 'chat' | 'speech' | 'audio' = 'configuration'
    try {
      const response = await fetch('http://127.0.0.1:6110/api/profile', { headers, signal: AbortSignal.timeout(5000) })
      if (!response.ok)
        throw new Error('profile')
      const profile = parse(profileSchema, await response.json())
      const ensure = async (definitionId: string, baseUrl: string) => {
        const existing = Object.values(configs.providers).find(provider => provider.definitionId === definitionId && provider.config.baseUrl === baseUrl)
        if (existing)
          return existing
        return configs.addProvider(definitionId, { baseUrl, apiKey: 'local-public-placeholder' })
      }
      const llm = await ensure('ollama', profile.llm.baseUrl)
      const tts = await ensure('openai-compatible-audio-speech', profile.tts.baseUrl)
      await providers.initializeProvider(llm.id)
      await providers.initializeProvider(tts.id)
      const card = cards.activeCard
      if (!card)
        throw new Error('character')
      await cards.updateCard(cards.activeCardId, {
        ...card,
        extensions: {
          ...card.extensions,
          airi: {
            ...card.extensions.airi,
            modules: {
              ...card.extensions.airi.modules,
              consciousness: { ...card.extensions.airi.modules.consciousness, provider: llm.id, model: profile.llm.model },
              speech: { ...card.extensions.airi.modules.speech, provider: tts.id, model: profile.tts.model, voice_id: profile.tts.voice },
            },
          },
        },
      })
      await speech.selectProviderModel(tts.id, profile.tts.model, profile.tts.voice)
      await speech.selectSource(tts.id)
      const selections = cards.getModules(cards.activeCardId)
      phase = 'chat'
      const answer = await text.generateText({ providerId: selections.consciousness.provider, model: selections.consciousness.model, maxTokens: 16 })({ turns: [
        { id: 'local-launcher-probe', type: 'user', content: [{ type: 'text', text: 'Reply with OK.' }] },
      ] }, AbortSignal.timeout(120_000))
      if (!answer.trim())
        throw new Error('empty-answer')
      phase = 'speech'
      const client = await providers.getProviderInstance<SpeechProvider>(selections.speech.provider)
      const audio = await speech.speech(client, selections.speech.model, 'Система готова.', selections.speech.voice_id, { responseFormat: 'wav' })
      phase = 'audio'
      const context = new AudioContext()
      try {
        const decoded = await context.decodeAudioData(audio)
        if (decoded.duration <= 0 || !decoded.getChannelData(0).some(sample => Math.abs(sample) > 0.001))
          throw new Error('empty-audio')
      }
      finally {
        await context.close()
      }
      await providers.forceProviderConfigured(llm.id)
      await providers.forceProviderConfigured(tts.id)
      const confirmation = await fetch('http://127.0.0.1:6110/api/confirm', { method: 'POST', headers, body: JSON.stringify({ ok: true }), signal: AbortSignal.timeout(5000) })
      if (!confirmation.ok)
        throw new Error('confirmation')
      window.parent.postMessage({ type: 'local-launcher', session, ok: true }, 'http://127.0.0.1:6110')
    }
    catch {
      await fetch('http://127.0.0.1:6110/api/confirm', {
        method: 'POST',
        headers,
        body: JSON.stringify({ ok: false, error: phase }),
        signal: AbortSignal.timeout(5000),
      }).catch(() => undefined)
      window.parent.postMessage({ type: 'local-launcher', session, ok: false }, 'http://127.0.0.1:6110')
    }
  }
}
