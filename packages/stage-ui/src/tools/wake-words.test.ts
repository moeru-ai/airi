import type { ExecutableTool } from '@xsai/text'

import type { useWakeWordsStore } from '../stores/wake-words'

import { describe, expect, it, vi } from 'vitest'
import { reactive } from 'vue'

import { kwsModel } from '../libs/voice/kws-model'
import { resolveWakeWords, validateWakeWords } from '../libs/voice/wake-words'
import { createWakeWordTool } from './wake-words'

type SetWords = ReturnType<typeof useWakeWordsStore>['setWords']

const toolOptions = { callId: 'call-1' } satisfies Parameters<ExecutableTool['execute']>[1]

/** Validates like the store and resolves conflicts against one other card that already claims `AE1 L IH0 S`. */
function createSetWords() {
  const other = { characterId: 'other', words: [{ text: 'Alice', modelId: kwsModel.id, pronunciations: [['AE1', 'L', 'IH0', 'S']] }] }
  return vi.fn<SetWords>(async (characterId, value, model) => {
    const words = validateWakeWords(value, model)
    const { conflicts } = resolveWakeWords([other, { characterId, words }], {})
    return { status: 'saved' as const, conflicts: conflicts.filter(conflict => conflict.candidates.some(candidate => candidate.characterId === characterId)) }
  })
}

describe('configure_wake_words tool', () => {
  it('edits the captured character with the pinned model and returns conflicts as data', async () => {
    const setWords = createSetWords()
    const agentTool = await createWakeWordTool({ characterId: 'turn-character', setWords })

    const result = await agentTool.execute({ words: [{ text: 'Alice', pronunciations: [['AE1', 'L', 'IH0', 'S'], ['ài', 'l', 'ì', 's', 'ī']] }] }, toolOptions)

    expect(setWords).toHaveBeenCalledWith('turn-character', [{ text: 'Alice', modelId: kwsModel.id, pronunciations: [['AE1', 'L', 'IH0', 'S'], ['ài', 'l', 'ì', 's', 'ī']] }], expect.objectContaining({ id: kwsModel.id }))
    expect(JSON.parse(String(result))).toEqual({
      status: 'saved',
      conflicts: [{
        tokens: ['AE1', 'L', 'IH0', 'S'],
        active: false,
        owner: null,
        claimedBy: [{ characterId: 'other', text: 'Alice' }, { characterId: 'turn-character', text: 'Alice' }],
      }],
    })
  })

  // ROOT CAUSE:
  //
  // A conflict returned `tokens` from the reactive card store as a Vue proxy.
  // xsAI calls `structuredClone(steps)` before the next request, so the turn failed.
  //
  // We fixed this by copying the tokens into a plain array.
  it('returns conflict data that the next model request can clone', async () => {
    const cards = reactive([{ characterId: 'other', words: [{ text: 'Alice', modelId: kwsModel.id, pronunciations: [['AE1', 'L', 'IH0', 'S']] }] }])
    const setWords = vi.fn<SetWords>(async (characterId, value, model) => {
      const { conflicts } = resolveWakeWords([...cards, { characterId, words: validateWakeWords(value, model) }], {})
      return { status: 'saved' as const, conflicts }
    })
    const agentTool = await createWakeWordTool({ characterId: 'turn-character', setWords })

    const result = await agentTool.execute({ words: [{ text: 'Alice', pronunciations: [['AE1', 'L', 'IH0', 'S']] }] }, toolOptions)

    expect(structuredClone(result)).toEqual(result)
  })

  it('rejects tokens outside the model vocabulary without saving', async () => {
    const setWords = createSetWords()
    const agentTool = await createWakeWordTool({ characterId: 'turn-character', setWords })

    const result = await agentTool.execute({ words: [{ text: 'Alice', pronunciations: [['alice']] }] }, toolOptions)

    expect(JSON.parse(String(result))).toEqual({ status: 'rejected', reason: 'Wake word pronunciation does not match the selected model vocabulary' })
  })

  // A live wake word failed because the character wrote "Hey" as EY1 without HH, and a called name changed its tone.
  // The description keeps the examples that prevent these mistakes.
  it('teaches complete English phones, separate pinyin tokens, and automatic tone variants', async () => {
    const { description } = await createWakeWordTool({ characterId: 'turn-character', setWords: createSetWords() })

    expect(description).toContain('HH EY1')
    expect(description).toContain('h ēi y ī l ū')
    expect(description).toContain('other tones of each final')
  })

  it('does not offer model control tokens as pronunciations', async () => {
    const agentTool = await createWakeWordTool({ characterId: 'turn-character', setWords: createSetWords() })

    expect(agentTool.description).toContain('AE1')
    expect(agentTool.description).not.toContain('<unk>')
    expect(agentTool.inputSchema.schema).toMatchObject({
      type: 'object',
      required: ['words'],
      properties: { words: { items: { required: expect.arrayContaining(['text', 'pronunciations']) } } },
    })
  })

  // OpenAI-compatible providers with strict schemas rejected the whole request with 400 when a nested object allowed other keys.
  it('closes every object in the parameter schema', async () => {
    const agentTool = await createWakeWordTool({ characterId: 'turn-character', setWords: createSetWords() })

    expect(agentTool.inputSchema.schema).toMatchObject({
      additionalProperties: false,
      properties: { words: { items: { additionalProperties: false } } },
    })
  })
})
