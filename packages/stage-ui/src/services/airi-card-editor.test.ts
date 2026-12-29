import type { Card } from '@proj-airi/ccc'

import type { AiriExtension } from '../types/airiCard'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { applyAiriCardEditorModules, getAiriCardEditorModuleSettings, safeParseAiriCardDraft } from './airi-card-editor'

describe('airi card editor validation', () => {
  // https://github.com/moeru-ai/airi/issues/2108
  it('preserves display text and accepts optional empty fields for Issue #2108', () => {
    // ROOT CAUSE:
    //
    // The creation dialog normalized every input event and treated optional
    // CCv3 text fields as required. Multi-word names were rewritten while
    // otherwise valid minimal cards could not be saved.
    //
    // We fixed this by preserving draft input and normalizing only required
    // boundary fields through the shared Valibot schema.
    const result = safeParseAiriCardDraft({
      ...createCard(),
      name: '  Iru Chan  ',
      description: '',
      personality: '',
      scenario: '',
      systemPrompt: '',
      postHistoryInstructions: '',
    }, '{ "steps": 12 }')

    expect(result.success).toBe(true)
    if (!result.success)
      return

    expect(result.output.card.name).toBe('Iru Chan')
    expect(result.output.card.description).toBe('')
    expect(result.output.card.personality).toBe('')
    expect(result.output.card.scenario).toBe('')
    expect(result.output.card.systemPrompt).toBe('')
    expect(result.output.card.postHistoryInstructions).toBe('')
    expect(result.output.artistryOptions).toEqual({ steps: 12 })
  })

  // https://github.com/moeru-ai/airi/issues/2108
  it('rejects invalid required fields and Artistry JSON for Issue #2108', () => {
    expect(safeParseAiriCardDraft({ ...createCard(), name: '   ' }, '{}')).toEqual({
      success: false,
      error: 'name',
    })
    expect(safeParseAiriCardDraft({ ...createCard(), version: 'v1' }, '{}')).toEqual({
      success: false,
      error: 'version',
    })
    expect(safeParseAiriCardDraft(createCard(), '[]')).toEqual({
      success: false,
      error: 'invalid_artistry_json',
    })
    expect(safeParseAiriCardDraft(createCard(), '{')).toEqual({
      success: false,
      error: 'invalid_artistry_json',
    })
  })

  it('treats blank Artistry options as absent', () => {
    const result = safeParseAiriCardDraft(createCard(), '   ')

    expect(result.success).toBe(true)
    if (!result.success)
      return

    expect(result.output.artistryOptions).toBeUndefined()
  })

  it('keeps empty uploaded-card module fields inherited when saved', () => {
    // ROOT CAUSE:
    //
    // The editor replaced empty uploaded-card fields with the current global
    // settings during initialization. Saving an unrelated change then stored
    // these values as card overrides.
    //
    // We fixed this by keeping empty module fields in the editor state. The
    // saved card keeps these fields empty, so they inherit global settings.
    const uploadedCard: Card = {
      ...createCard(),
      description: 'Imported card',
      extensions: {
        airi: {
          modules: {
            consciousness: { provider: '', model: '' },
            vision: { provider: '', model: '' },
            speech: { provider: '', model: '', voice_id: '' },
            displayModelId: 'stale-module-model',
          },
          agents: {},
        },
      },
    }

    const moduleSettings = getAiriCardEditorModuleSettings(uploadedCard)
    const savedCard = applyAiriCardEditorModules({
      ...uploadedCard,
      description: 'Edited imported card',
    }, {
      ...moduleSettings,
      artistry: {
        provider: '',
        model: '',
        promptPrefix: '',
        widgetInstruction: '',
        spawnMode: 'bg_widget',
        options: undefined,
        autonomousEnabled: false,
        autonomousThreshold: 70,
      },
    })

    expect(savedCard.description).toBe('Edited imported card')
    expect(savedCard.extensions.airi.modules.consciousness).toEqual({ provider: '', model: '' })
    expect(savedCard.extensions.airi.modules.vision).toEqual({ provider: '', model: '' })
    expect(savedCard.extensions.airi.modules.speech).toMatchObject({ provider: '', model: '', voice_id: '' })
    expect(savedCard.extensions.airi.avatarModels).toEqual([])
    expect(savedCard.extensions.airi.modules).not.toHaveProperty('displayModelId')
  })

  afterEach(() => vi.unstubAllEnvs())

  it('keeps unlisted model-only overrides out of the Steam editor without erasing them', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const modules = {
      consciousness: { provider: '', model: 'legacy-chat' },
      vision: { provider: 'vision-official-provider', model: 'legacy-vision' },
      speech: { provider: '', model: 'legacy-speech', voice_id: 'old' },
    }
    const card = { ...createCard(), extensions: { airi: { modules, agents: {}, avatarModels: [] } } }
    const visible = getAiriCardEditorModuleSettings(card)
    expect(visible.consciousness).toEqual({ provider: '', model: '' })
    expect(visible.vision).toEqual({ provider: '', model: '' })
    expect(visible.speech).toEqual({ provider: '', model: '', voice_id: '' })
    const saved = applyAiriCardEditorModules(card, { ...visible, contextWindow: 33, artistry: { provider: '', model: '' } })
    expect(saved.extensions.airi.modules).toEqual(modules)
    expect(saved.extensions.airi.contextWindow).toBe(33)
  })

  it('keeps listed speech overrides editable and lets the Steam user restore inheritance', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const modules = {
      consciousness: { provider: '', model: 'auto' },
      vision: { provider: '', model: 'auto' },
      speech: { provider: '', model: 'listed', voice_id: 'voice' },
    }
    const card = { ...createCard(), extensions: { airi: { modules, agents: {}, avatarModels: [] } } }
    const models = [{ id: 'listed' }]
    const visible = getAiriCardEditorModuleSettings(card, models)
    expect(visible.speech).toEqual(modules.speech)
    const inherited = { provider: '', model: '', voice_id: '' }
    const result = applyAiriCardEditorModules(card, { ...visible, speech: inherited, artistry: { provider: '', model: '' } }, models)
    expect(result.extensions.airi.modules.speech).toEqual(inherited)
  })

  it('keeps hidden provider overrides off the Steam form and preserves them on unrelated edits', () => {
    vi.stubEnv('VITE_DISTRIBUTION', 'steam')
    const modules = {
      consciousness: { provider: 'openai', model: 'other' },
      vision: { provider: 'vision-ollama', model: 'other' },
      speech: { provider: 'elevenlabs', model: 'other', voice_id: 'external' },
      artistry: { provider: 'comfyui', model: 'other' },
    }
    const card = { ...createCard(), extensions: { airi: { modules, agents: {}, avatarModels: [] } } }
    const visible = getAiriCardEditorModuleSettings(card)
    expect(visible.consciousness).toEqual({ provider: '', model: '' })
    expect(visible.vision).toEqual({ provider: '', model: '' })
    expect(visible.speech).toEqual({ provider: '', model: '', voice_id: '' })
    const saved = applyAiriCardEditorModules(card, { ...visible, contextWindow: 22, artistry: { provider: 'none', model: '' } })
    expect(saved.extensions.airi.modules).toEqual(modules)
    const override = applyAiriCardEditorModules(card, { ...visible, consciousness: { provider: '', model: 'auto' }, artistry: { provider: 'none', model: '' } })
    expect(override.extensions.airi.modules.consciousness).toEqual({ provider: '', model: 'auto' })
  })

  it('preserves AIRI extension fields that are not editable in the form', () => {
    // ROOT CAUSE:
    //
    // Saving the editor rebuilt `extensions.airi.modules` from visible form
    // controls and reset `agents` to an empty object. Hidden settings such as
    // body models, backgrounds, advanced speech/artistry fields, and agent
    // prompts were therefore lost after an otherwise unrelated edit.
    //
    // We fix this by applying the editor-owned fields as a structured patch
    // over the existing extension.
    const existing: AiriExtension = {
      avatarModels: [{ id: 'old-avatar-model', displayModelId: 'old-display-model', type: 'vrm', config: {} }],
      defaultAvatarModelId: 'old-avatar-model',
      modules: {
        consciousness: { provider: 'old-chat', model: 'old-chat-model' },
        vision: { provider: 'old-vision', model: 'old-vision-model' },
        speech: {
          provider: 'old-speech',
          model: 'old-speech-model',
          voice_id: 'old-voice',
          pitch: 1.2,
          rate: 0.9,
          ssml: true,
          language: 'ja',
        },
        vrm: { source: 'url', url: 'https://example.com/avatar.vrm' },
        live2d: { source: 'file', file: 'models/avatar.model3.json' },
        activeBackgroundId: 'background-1',
        artistry: {
          enabled: true,
          provider: 'old-artistry',
          model: 'old-artistry-model',
          workflowId: 'workflow-1',
          autonomousTarget: 'user',
        },
      },
      agents: {
        minecraft: { prompt: 'Keep building.', enabled: true },
      },
    }

    const result = applyAiriCardEditorModules({
      ...createCard(),
      extensions: {
        thirdParty: { keep: true },
        airi: {
          ...existing,
          futureRootField: { keep: true },
        },
      },
    }, {
      contextWindow: 42,
      consciousness: { provider: 'new-chat', model: 'new-chat-model' },
      vision: { provider: 'new-vision', model: 'new-vision-model' },
      speech: { provider: 'new-speech', model: 'new-speech-model', voice_id: 'new-voice' },
      artistry: {
        provider: 'new-artistry',
        model: 'new-artistry-model',
        promptPrefix: 'portrait',
        widgetInstruction: 'Use the image widget.',
        spawnMode: 'widget',
        options: { steps: 12 },
        autonomousEnabled: true,
        autonomousThreshold: 80,
      },
    })

    const extension = result.extensions.airi

    expect(result.extensions.thirdParty).toEqual({ keep: true })
    expect(extension).toHaveProperty('futureRootField', { keep: true })
    expect(extension.modules.consciousness).toEqual({ provider: 'new-chat', model: 'new-chat-model' })
    expect(extension.modules.vision).toEqual({ provider: 'new-vision', model: 'new-vision-model' })
    expect(extension.modules.speech).toEqual({
      provider: 'new-speech',
      model: 'new-speech-model',
      voice_id: 'new-voice',
      pitch: 1.2,
      rate: 0.9,
      ssml: true,
      language: 'ja',
    })
    expect(extension.modules.vrm).toEqual(existing.modules.vrm)
    expect(extension.modules.live2d).toEqual(existing.modules.live2d)
    expect(extension.avatarModels).toEqual(existing.avatarModels)
    expect(extension.defaultAvatarModelId).toBe('old-avatar-model')
    expect(extension.modules.activeBackgroundId).toBe('background-1')
    expect(extension.modules.artistry).toEqual({
      enabled: true,
      provider: 'new-artistry',
      model: 'new-artistry-model',
      promptPrefix: 'portrait',
      workflowId: 'workflow-1',
      widgetInstruction: 'Use the image widget.',
      spawnMode: 'widget',
      options: { steps: 12 },
      autonomousEnabled: true,
      autonomousThreshold: 80,
      autonomousTarget: 'user',
    })
    expect(extension.agents).toEqual(existing.agents)
  })
})

function createCard(): Card {
  return {
    name: 'Iru',
    version: '1.0',
    greetings: [],
    messageExample: [],
  }
}
