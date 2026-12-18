import type { Recipe, RecipeDecision } from './recipe'

import { describe, expect, it } from 'vitest'

import { commandRecipeOf, decisionOptions, isBackgroundRecipe, judgeDecision, usableRecipes } from './recipe'

function recipe(overrides: Partial<Recipe>): Recipe {
  return {
    id: 'user:play',
    name: 'Play a game',
    description: 'Starts a game when the owner wants to play.',
    instructions: 'Open the requested game.',
    keywords: ['想玩粥了'],
    source: 'user',
    enabled: true,
    approved: true,
    ...overrides,
  }
}

describe('recipes', () => {
  // A model proposal waits for the owner's first approval. Disabled recipes never run.
  it('runs only enabled and approved recipes', () => {
    const proposals = [recipe({ id: 'model:new', source: 'model', approved: false }), recipe({ id: 'user:off', enabled: false }), recipe({})]

    expect(usableRecipes(proposals).map(entry => entry.id)).toEqual(['user:play'])
  })

  // Only a code word at the start of a message starts a recipe. An older word without `/` works the same way.
  it('starts the recipe whose code word a message starts with', () => {
    const recipes = [
      recipe({ keywords: ['/play'] }),
      recipe({ id: 'user:game-night', keywords: ['想玩粥了', '/Play-Night'] }),
    ]

    expect(commandRecipeOf(recipes, '/play a game')?.id).toBe('user:play')
    expect(commandRecipeOf(recipes, '/play-night with friends')?.id).toBe('user:game-night')
    expect(commandRecipeOf(recipes, '/想玩粥了，来一局')?.id).toBe('user:game-night')
    expect(commandRecipeOf(recipes, '/player')).toBeUndefined()
    expect(commandRecipeOf(recipes, '想玩粥了')).toBeUndefined()
    expect(commandRecipeOf(recipes, 'save this: /play')).toBeUndefined()
  })

  // A recipe joins the conversation unless it runs a task with a result.
  it('runs a recipe in the background when it says so', () => {
    expect(isBackgroundRecipe(recipe({}))).toBe(false)
    expect(isBackgroundRecipe(recipe({ background: true }))).toBe(true)
  })

  // The character only says which answer fits. Code picks what follows.
  describe('decisions', () => {
    const annoyed: RecipeDecision = {
      question: { type: 'noul', instructions: 'Is the owner annoyed?', criteria: { true: 'Annoyed', false: 'Not annoyed' } },
      actions: { true: { kind: 'stay-quiet' }, false: { kind: 'recipe', recipeId: 'user:remind' } },
    }

    it('numbers the answers of each question type in order', () => {
      expect(decisionOptions(annoyed.question).map(option => option.id)).toEqual(['yes', 'no'])
      expect(decisionOptions({ type: 'choice', instructions: 'Mood?', criteria: { option_1: 'Tired', option_2: 'Excited' } })).toEqual([
        { id: '1', key: 'option_1', meaning: 'Tired' },
        { id: '2', key: 'option_2', meaning: 'Excited' },
      ])
    })

    // A judgment always commits to one answer, so every answer leads to its action.
    it('runs the action of the answer that the character picked', () => {
      expect(judgeDecision(annoyed, 'yes')).toEqual({ option: { id: 'yes', key: 'true', meaning: 'Annoyed' }, action: { kind: 'stay-quiet' } })
      expect(judgeDecision(annoyed, 'no')).toMatchObject({ action: { kind: 'recipe', recipeId: 'user:remind' } })
    })

    it('names what an answer got wrong, so the character can fix its call', () => {
      expect(judgeDecision(annoyed, 'maybe')).toBe('The answer must be one of: yes, no.')
    })
  })
})
