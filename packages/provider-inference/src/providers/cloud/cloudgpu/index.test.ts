import { describe, expect, it } from 'vitest'

import { getDefinedProvider } from '../../../index'
import { CLOUDGPU_DEFAULT_BASE_URL, providerCloudgpu, toCloudgpuChatModels } from './index'

describe('cloudgpu provider', () => {
  it('is registered with the CloudGPU endpoint as default', () => {
    expect(getDefinedProvider('cloudgpu')).toBe(providerCloudgpu)
    expect(CLOUDGPU_DEFAULT_BASE_URL).toBe('https://cloudgpu.app/v1/')
  })

  it('keeps only chat models from the mixed model list', () => {
    const models = toCloudgpuChatModels([
      { id: 'seedream-5-flash', type: 'image' },
      { id: 'hailuo-2.3', type: 'video' },
      { id: 'wan-3.0', type: 'video' },
      { id: 'untyped-model' },
      { id: 'flux-1-schnell', type: 'image' },
      { id: 'text-embedding-3' },
      { id: 'bge-reranker-v2' },
      { id: 'kokoro-tts', type: 'tts' },
      { id: 'whisper-v3', type: 'transcription' },
      { id: 'asr-v3' },
      { id: 'studio-speech' },
      { id: 'clip-audio' },
      { id: 'photo-image' },
      { id: 'meeting-transcription' },
      { id: 'deepseek-v4.1-flash', type: 'chat' },
      { id: 'glm-5.1', type: 'chat' },
      { id: 'auto', type: 'chat', name: 'Auto' },
    ])

    expect(models).toEqual([
      {
        id: 'deepseek-v4.1-flash',
        name: 'deepseek-v4.1-flash',
        provider: 'cloudgpu',
      },
      {
        id: 'glm-5.1',
        name: 'glm-5.1',
        provider: 'cloudgpu',
      },
      {
        id: 'auto',
        name: 'Auto',
        provider: 'cloudgpu',
      },
    ])
  })

  it('keeps a chat model even when its ID contains a non-chat task name', () => {
    expect(toCloudgpuChatModels([{ id: 'audio-chat', type: 'chat' }])).toEqual([
      { id: 'audio-chat', name: 'audio-chat', provider: 'cloudgpu' },
    ])
  })
})
