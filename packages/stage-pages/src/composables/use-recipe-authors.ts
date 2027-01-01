import type { Recipe } from '@proj-airi/core-agent'
import type { RecipeSignatureView } from '@proj-airi/stage-ui/libs/recipe-signature'

import { useAuthStore } from '@proj-airi/stage-ui/stores/auth'
import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

type Author = NonNullable<RecipeSignatureView['release']>['author']

export function useRecipeAuthors() {
  const { t } = useI18n()
  const auth = useAuthStore()
  const signatures = useRecipeSignaturesStore()

  /** The current nickname of an author. Without an answer of Cloud, it is the nickname in the signature. */
  function nameOf(author: Author) {
    const known = signatures.authors.get(author.id)
    return known ? known.name || t('settings.pages.modules.memory-long-term.recipes.signature.author_deleted') : author.name
  }

  /** Whether the owner signed the recipe. Until Cloud answers, only a recipe from a file counts as signed by another person. */
  function isOwn(recipe: Recipe, view: RecipeSignatureView | undefined) {
    if (!view?.release)
      return false
    return signatures.authors.get(view.release.author.id)?.own ?? recipe.source !== 'imported'
  }

  const ownAvatar = computed(() => ({ src: auth.user?.image, seed: auth.user?.id }))

  /** An own signature has the avatar of the account, so the avatar of a draft stays when the owner signs it. */
  function avatarOf(author: Author, own = signatures.authors.get(author.id)?.own) {
    return own ? ownAvatar.value : { seed: author.id }
  }

  return { nameOf, isOwn, avatarOf, ownAvatar }
}
