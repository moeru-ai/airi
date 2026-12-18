import type { Recipe, RecipeFields, RecipeShown } from '@proj-airi/stage-ui/stores/recipes'

import en from '@proj-airi/i18n/locales/en'

import { createPinia, disposePinia } from 'pinia'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render } from 'vitest-browser-vue'
import { createI18n } from 'vue-i18n'

import RecipeEditor from './recipe-editor.vue'

// The editor keeps the form of a recipe with changes as a draft by the recipe id, so each test has its own recipe.
let recipes = 0

function recipe(instructions: string, keywords: Recipe['keywords'] = []): Recipe {
  return { id: `model:${++recipes}`, name: 'Owner energy', description: 'Adjusts replies.', instructions, keywords, source: 'model', enabled: true, approved: true }
}

const RENAMED = 'Owner energy, renamed'

// The editor reads the card storage of the recipe and the account from their stores.
let pinia: ReturnType<typeof createPinia>

/**
 * Opens a recipe, changes the field with `label` to `value`, and saves it. Save waits for a change, so that change is
 * the one change. Resolves to the fields that the editor gives to save.
 */
async function saveChanged(stored: Recipe, label = 'Name', value = RENAMED) {
  const onChange = vi.fn(async (_fields: Partial<RecipeFields>, _shown: RecipeShown) => 'saved' as const)
  const screen = await render(RecipeEditor, {
    props: { type: stored.decision ? 'decision' as const : 'instructions' as const, recipe: stored, targets: [stored], onChange },
    global: { plugins: [pinia, createI18n({ legacy: false, locale: 'en', messages: { en } })] },
  })
  await screen.getByLabelText(label, { exact: true }).fill(value)
  await screen.getByRole('button', { name: 'Save' }).click()
  await expect.poll(() => onChange.mock.calls.length).toBe(1)
  return onChange.mock.calls[0]?.[0]
}

describe('recipe editor', () => {
  beforeEach(() => {
    pinia = createPinia()
  })

  // The editor unmounts before its Pinia goes, so no store runs on a disposed Pinia.
  afterEach(() => {
    cleanup()
    disposePinia(pinia)
  })

  // Save gives only the fields that the owner changed, so every other field keeps what storage has.
  it('saves only the field that the owner changed', async () => {
    const stored = recipe('Start with the next step.', ['adhd', '专注'])

    expect(await saveChanged(stored)).toEqual({ name: RENAMED })
  })

  // A change of the question saves the decision with its keywords, every answer, and its action.
  it('loads a stored choice decision and saves it back with the new question', async () => {
    const stored: Recipe = {
      ...recipe('', ['累']),
      decision: {
        question: { type: 'choice', instructions: 'How does the owner seem?', criteria: { option_1: 'Tired', option_2: 'Excited', option_3: 'Neutral' } },
        actions: { option_1: { kind: 'hint', text: 'Keep it short.' }, option_2: { kind: 'stay-quiet' } },
      },
    }

    expect(await saveChanged(stored, 'Question', 'How does the owner feel?')).toEqual({ decision: { ...stored.decision, question: { ...stored.decision!.question, instructions: 'How does the owner feel?' } } })
  })

  it('keeps a background recipe in the background', async () => {
    const stored = { ...recipe('Compare three options.'), background: true }

    expect(await saveChanged(stored)).toEqual({ name: RENAMED })
  })
})
