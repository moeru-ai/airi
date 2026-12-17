import type { BubbleCardOwner } from '../../../libs/bubble-cards'
import type { CardScript } from '../../../libs/bubble-cards/script'

import { PROFILE_CHAT_SCOPE_ID } from '@proj-airi/stage-shared/storage'

import { storedFor } from '../../../libs/bubble-cards/card-storage'
import { useRecipeStorageStore } from '../../../stores/recipe-storage'
import { useRecipesStore } from '../../../stores/recipes'

/**
 * The storage that a card draws with: the storage of its recipe in the chat space of the profile, as `script` reads
 * it. The card table chooses a card with it and the card draws with it, so both see the same value. The first call
 * starts the read, and the card draws again when the read ends.
 */
export function storedOfCard(script: CardScript, owner: BubbleCardOwner): unknown {
  if (owner.type !== 'recipe')
    return null
  // A preview of a change reads the storage of the recipe that the change replaces, as its cards will after approval.
  const recipeId = useRecipesStore().recipes.find(recipe => recipe.id === owner.id)?.replaces ?? owner.id
  return storedFor(script, useRecipeStorageStore().recordOf(recipeId, PROFILE_CHAT_SCOPE_ID))
}
