import type { SettingsSearchModule } from '@proj-airi/stage-ui/libs/settings-search'

import { settingsSearchItemKey } from '@proj-airi/stage-shared/settings-search'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'

/** The marker of a recipe's row. The page and its module share it. */
export function recipeSearchKey(id: string) {
  return settingsSearchItemKey('recipe', id)
}

/** The recipes that ship with the app. The page shows them before the recipes of the owner and the character. */
export const BUILTIN_RECIPES = [
  {
    id: 'builtin:reply-cards',
    title: (t: (key: string) => string) => t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.name'),
    description: (t: (key: string) => string) => t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.description'),
  },
  {
    id: 'builtin:questions',
    title: (t: (key: string) => string) => t('settings.pages.modules.memory-long-term.recipes.builtin.questions.name'),
    description: (t: (key: string) => string) => t('settings.pages.modules.memory-long-term.recipes.builtin.questions.description'),
  },
  {
    id: 'builtin:stickers',
    title: (t: (key: string) => string) => t('settings.pages.modules.memory-long-term.recipes.builtin.stickers.name'),
    description: (t: (key: string) => string) => t('settings.pages.modules.memory-long-term.recipes.builtin.stickers.description'),
  },
] as const

/** The recipes page, with the built-in recipes and the stored recipes by name. The stored ones load from IndexedDB first. */
export default {
  routes: [{
    path: '/settings/modules/memory-long-term-recipes',
    items: async ({ t }) => {
      const recipes = useRecipesStore()
      await recipes.ready()
      return [
        ...BUILTIN_RECIPES.map(recipe => ({ title: recipe.title(t), key: recipeSearchKey(recipe.id) })),
        ...recipes.recipes.map(recipe => ({ title: recipe.name, key: recipeSearchKey(recipe.id) })),
      ]
    },
  }],
} satisfies SettingsSearchModule
