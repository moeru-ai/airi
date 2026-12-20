import type { Recipe } from '@proj-airi/core-agent'

import { describe, expect, it, vi } from 'vitest'

import { createJudgeRecipeTool, judgmentSkillText } from './judge-recipe'

function recipe(overrides: Partial<Recipe>): Recipe {
  return { id: 'user:recipe', name: 'Recipe', description: '', instructions: '', keywords: ['烦'], source: 'user', enabled: true, approved: true, ...overrides }
}

const remind = recipe({ id: 'user:remind', name: 'Remind me', instructions: 'Remind the owner.' })
const research = recipe({ id: 'user:research', name: 'Research', instructions: 'Compare options.', background: true })
const mood = recipe({
  id: 'user:mood',
  name: 'Mood',
  decision: {
    question: { type: 'choice', instructions: 'What is the owner doing?', criteria: { option_1: 'Watching a video', option_2: 'Coding' } },
    actions: { option_1: { kind: 'stay-quiet' }, option_2: { kind: 'recipe', recipeId: 'user:research' } },
  },
})
const annoyed = recipe({
  id: 'user:annoyed',
  name: 'Annoyed',
  decision: {
    question: { type: 'noul', instructions: 'Is the owner annoyed?', criteria: { true: 'Annoyed', false: 'Not annoyed' } },
    actions: { true: { kind: 'hint', text: 'Keep it short.' }, false: { kind: 'recipe', recipeId: 'user:mood' } },
  },
})
const later = recipe({
  id: 'user:later',
  name: 'Later',
  decision: {
    question: { type: 'noul', instructions: 'Does the owner want a reminder?', criteria: { true: 'Yes', false: 'No' } },
    actions: { true: { kind: 'recipe', recipeId: 'user:remind' } },
  },
})

async function judge(input: Record<string, unknown>) {
  const start = vi.fn(async () => ({ status: 'started' as const }))
  const decisions = [annoyed, mood, later]
  // The model read every question of these decisions in the send.
  const [tool] = await createJudgeRecipeTool({ current: () => decisions, shown: id => decisions.find(entry => entry.id === id)?.decision, show: vi.fn(), recipes: () => [remind, research, mood, annoyed, later], start, load: async entry => ({ instructions: entry.instructions.trim() }) })
  const result = JSON.parse(String(await tool!.execute(input, { callId: 'call' })))
  return { result, start }
}

describe('judgment tool', () => {
  // The character judges without seeing what each answer leads to.
  it('gives only the question and the answers, never what follows them', () => {
    const text = judgmentSkillText(annoyed)

    expect(text).toContain('Is the owner annoyed?')
    expect(text).toContain('- yes: Annoyed')
    expect(text).toContain('- no: Not annoyed')
    expect(text).not.toContain('Keep it short.')
    expect(text).not.toContain('Mood')
  })

  // A judgment always commits to one answer, so the next step always follows the answer that the character picked.
  it('feeds the next step of the answer that the character picked', async () => {
    expect((await judge({ recipe: 'user:annoyed', answer: 'yes' })).result).toEqual({ status: 'judged', name: 'Annoyed', answer: 'Annoyed', next: 'Reply, and keep this in mind: Keep it short.', follow: { kind: 'hint', text: 'Keep it short.' } })
    const later = (await judge({ recipe: 'user:later', answer: 'yes' })).result
    expect(later.next).toBe('Follow the steps of "Remind me":\nRemind the owner.')
    expect(later.follow).toEqual({ kind: 'recipe', name: 'Remind me', mode: 'steps' })
    expect((await judge({ recipe: 'user:later', answer: 'no' })).result).toMatchObject({ next: 'Reply as usual.', follow: { kind: 'reply' } })
  })

  // An answer can lead to another judgment, so decisions chain. A background recipe starts from code.
  it('chains into the next judgment, and starts a background recipe', async () => {
    const chainedResult = (await judge({ recipe: 'user:annoyed', answer: 'no' })).result
    const chained = chainedResult.next as string
    expect(chainedResult.follow).toEqual({ kind: 'recipe', name: 'Mood', mode: 'decision' })
    expect(chained).toContain('What is the owner doing?')
    expect(chained).toContain('- 2: Coding')

    const { result, start } = await judge({ recipe: 'user:mood', answer: '2' })
    expect(start).toHaveBeenCalledWith(research)
    expect(result.next).toContain('"Research" runs in the background')
    expect(result.follow).toEqual({ kind: 'recipe', name: 'Research', mode: 'background' })
    expect((await judge({ recipe: 'user:mood', answer: '1' })).result).toMatchObject({ next: 'Do not reply to this message. End this turn with no text.', follow: { kind: 'stay-quiet' } })
  })

  it('names what a call got wrong, so the character can fix it', async () => {
    expect((await judge({ recipe: 'user:annoyed', answer: 'maybe' })).result).toEqual({ status: 'invalid', reason: 'The answer must be one of: yes, no.' })
    expect((await judge({ recipe: 'user:unknown', answer: 'yes' })).result.reason).toContain('No decision recipe of this turn has that id')
    expect((await judge({ recipe: 'user:annoyed' })).result.reason).toContain('→ at answer')
  })
})
