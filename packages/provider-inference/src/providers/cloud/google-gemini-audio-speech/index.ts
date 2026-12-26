import type { SpeechModel, SpeechModelOptions } from '@xsai/audio'

import { GoogleGenAI } from '@google/genai'
import { toWavFromPCM16 } from '@proj-airi/audio/encoding'
import { z } from 'zod'

import { defineProvider } from '../../registry'

const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com/v1beta/'
const DEFAULT_MODEL = 'gemini-3.8-flash-tts'

const googleGeminiSpeechConfigSchema = z.object({
  apiKey: z.string(),
  baseUrl: z.string().default(DEFAULT_BASE_URL),
})

type GoogleGeminiSpeechConfig = z.input<typeof googleGeminiSpeechConfigSchema>

const googleGeminiTtsModels = [
  'gemini-3.8-flash-tts',
  'gemini-3.8-flash-lite-tts',
] as const

const googleGeminiTtsVoices: Array<[string, string]> = [
  ['Zephyr', 'Bright'],
  ['Puck', 'Upbeat'],
  ['Charon', 'Informative'],
  ['Kore', 'Firm'],
  ['Fenrir', 'Excitable'],
  ['Leda', 'Youthful'],
  ['Orus', 'Firm'],
  ['Aoede', 'Breezy'],
  ['Callirrhoe', 'Easy-going'],
  ['Autonoe', 'Bright'],
  ['Enceladus', 'Breathy'],
  ['Iapetus', 'Clear'],
  ['Umbriel', 'Easy-going'],
  ['Algieba', 'Smooth'],
  ['Despina', 'Smooth'],
  ['Erinome', 'Clear'],
  ['Algenib', 'Gravelly'],
  ['Rasalgethi', 'Informative'],
  ['Laomedeia', 'Upbeat'],
  ['Achernar', 'Soft'],
  ['Alnilam', 'Firm'],
  ['Schedar', 'Even'],
  ['Gacrux', 'Mature'],
  ['Pulcherrima', 'Forward'],
  ['Achird', 'Friendly'],
  ['Zubenelgenubi', 'Casual'],
  ['Vindemiatrix', 'Gentle'],
  ['Sadachbia', 'Lively'],
  ['Sadaltager', 'Knowledgeable'],
  ['Sulafat', 'Warm'],
]

function normalizeBaseUrl(baseUrl: string | undefined) {
  const value = baseUrl?.trim() || DEFAULT_BASE_URL
  return value.endsWith('/') ? value : `${value}/`
}

function decodeBase64(base64: string) {
  const binary = atob(base64)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index)
  return bytes
}

function createSpeechModel(
  apiKey: string,
  baseUrl: string,
  resolvedModel: string,
  extraOptions?: Record<string, unknown>,
): SpeechModel {
  const client = new GoogleGenAI({
    apiKey,
    // baseUrl already includes the API version path, so apiVersion is empty to avoid appending it twice.
    httpOptions: { apiVersion: '', baseUrl },
  })

  return async (options: SpeechModelOptions) => {
    if (!options.input)
      throw new Error('Missing input text for Gemini TTS')
    if (!resolvedModel)
      throw new Error('Missing model for Gemini TTS')

    const isGemini38 = resolvedModel.startsWith('gemini-3.8')
    const temperature = typeof extraOptions?.temperature === 'number' ? extraOptions.temperature : undefined
    const response = await client.models.generateContent({
      model: resolvedModel,
      contents: [{ parts: [{ text: options.input }] }],
      config: {
        responseModalities: ['AUDIO'],
        speechConfig: {
          voiceConfig: { prebuiltVoiceConfig: { voiceName: options.voice || 'Kore' } },
        },
        ...(!isGemini38 && temperature !== undefined ? { temperature } : {}),
      },
    })

    const audio = response.candidates?.[0]?.content?.parts?.find(part => part.inlineData?.data)?.inlineData?.data
    if (!audio)
      throw new Error('Gemini TTS response missing audio data')

    const decoded = decodeBase64(audio)
    const isWav = decoded.length >= 4 && decoded[0] === 0x52 && decoded[1] === 0x49 && decoded[2] === 0x46 && decoded[3] === 0x46
    const wavBytes = isWav ? decoded : toWavFromPCM16(decoded, 24000)

    return new Response(wavBytes, {
      status: 200,
      headers: { 'Content-Type': 'audio/wav' },
    })
  }
}

export const providerGoogleGeminiAudioSpeech = defineProvider<GoogleGeminiSpeechConfig, 'google-gemini-audio-speech'>({
  id: 'google-gemini-audio-speech',
  name: 'Google Gemini',
  nameLocalize: ({ t }) => t('settings.pages.providers.provider.google-gemini-audio-speech.title'),
  description: 'aistudio.google.com',
  descriptionLocalize: ({ t }) => t('settings.pages.providers.provider.google-gemini-audio-speech.description'),
  tasks: ['text-to-speech', 'tts'],
  icon: 'i-lobe-icons:gemini',
  iconColor: 'i-lobe-icons:gemini-color',
  createProviderConfig: () => googleGeminiSpeechConfigSchema,
  createProvider(config) {
    const apiKey = config.apiKey.trim()
    const baseUrl = normalizeBaseUrl(config.baseUrl)
    return {
      speech: (model?: string, options?: Record<string, unknown>) => {
        const resolvedModel = model || (typeof options?.model === 'string' ? options.model : DEFAULT_MODEL)
        return createSpeechModel(apiKey, baseUrl, resolvedModel, options)
      },
    }
  },
  validationRequiredWhen: config => Boolean(config.apiKey?.trim()),
  validators: {
    validateConfig: [
      ({ t }) => ({
        id: 'google-gemini-audio-speech:check-config',
        name: t('settings.pages.providers.catalog.edit.validators.openai-compatible.check-config.title'),
        validator: async (config) => {
          const valid = Boolean(config.apiKey?.trim())
          return {
            errors: valid ? [] : [{ error: new Error('API Key is required.') }],
            reason: valid ? '' : 'API Key is required.',
            reasonKey: '',
            valid,
          }
        },
      }),
    ],
  },
  extraMethods: {
    listModels: async () => googleGeminiTtsModels.map(id => ({
      id,
      name: id.split('-').map(word => `${word[0].toUpperCase()}${word.slice(1)}`).join(' '),
      provider: 'google-gemini-audio-speech',
      description: 'Gemini API text-to-speech model',
      capabilities: ['text-to-speech'],
    })),
    voiceCatalogConfig: () => ({}),
    listVoices: async () => googleGeminiTtsVoices.map(([id, style]) => ({
      id,
      name: id,
      provider: 'google-gemini-audio-speech',
      description: style,
      languages: [{ code: 'auto', title: 'Auto' }],
      compatibleModels: [...googleGeminiTtsModels],
    })),
  },
})
