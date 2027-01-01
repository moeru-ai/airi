<script setup lang="ts">
import type { RecipeSignatureView } from '@proj-airi/stage-ui/libs/recipe-signature'
import type { Recipe } from '@proj-airi/stage-ui/stores/recipes'

import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { Avatar } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useRecipeAuthors } from '../../../../composables/use-recipe-authors'
import { useRecipeStandings } from './recipe-standings'

/** The author, the version, and the signature of a recipe in one row of the edit page. A click opens the signature page. */
const props = defineProps<{
  recipe: Recipe
  view: RecipeSignatureView
  /** A block has its own message above the row, so the row shows no standing. */
  blocked: boolean
}>()

const emit = defineEmits<{ (e: 'open'): void }>()

const { t } = useI18n()
const signatures = useRecipeSignaturesStore()
const { nameOf, isOwn, avatarOf } = useRecipeAuthors()
const { labels, toneOf } = useRecipeStandings()

const TONE_CLASSES = {
  neutral: { text: 'text-neutral-600 dark:text-neutral-300', icon: '' },
  warning: { text: 'text-amber-700 dark:text-amber-300', icon: 'i-mingcute:warning-fill text-amber-500 dark:text-amber-400' },
  danger: { text: 'text-red-700 dark:text-red-300', icon: 'i-mingcute:close-circle-fill text-red-500 dark:text-red-400' },
}

const author = computed(() => props.view.release?.author)
const own = computed(() => isOwn(props.recipe, props.view))
const name = computed(() => {
  if (author.value)
    return nameOf(author.value)
  if (props.recipe.signed || props.recipe.source === 'imported')
    return t('settings.pages.modules.memory-long-term.recipes.signature.author_unknown')
  return props.recipe.source === 'user' ? t('settings.pages.modules.memory-long-term.recipes.sources.user') : t('settings.pages.modules.memory-long-term.recipes.sources.model')
})

/** The owner can sign the recipe now, so the row offers it, and the standing goes under the name. */
const signable = computed(() => signatures.signedIn && !props.blocked && props.recipe.approved && ['unsigned', 'changed', 'invalid'].includes(props.view.standing))
const standing = computed(() => labels.value[props.view.standing])
const tone = computed(() => TONE_CLASSES[signable.value ? 'neutral' : toneOf(props.view.standing)])
const facts = computed(() => [
  props.view.release && t('settings.pages.modules.memory-long-term.recipes.signature.version', { version: props.view.release.version }),
  signable.value && standing.value,
].filter(Boolean).join(' · '))
</script>

<template>
  <button
    type="button"
    :class="[
      'min-h-14 w-full flex items-center gap-3', 'rounded-xl px-3 py-2.5', 'text-left',
      'bg-neutral-100 dark:bg-neutral-800',
      'transition-colors duration-150', 'hover:bg-neutral-200/80 dark:hover:bg-neutral-700/80',
      'outline-none focus-visible:outline-2 focus-visible:outline-primary-400',
    ]"
    @click="emit('open')"
  >
    <Avatar v-if="author" :key="author.id" v-bind="avatarOf(own ? undefined : author)" :class="['size-8 shrink-0 rounded-full']" />
    <span :class="['min-w-0 flex flex-1 flex-col']">
      <span :class="['truncate', 'text-sm font-medium']">{{ name }}</span>
      <span v-if="facts" :class="['truncate', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ facts }}</span>
    </span>
    <span :class="['shrink-0 flex items-center gap-1', 'text-sm font-medium', tone.text]">
      <template v-if="!blocked">
        <span v-if="tone.icon" :class="['size-4.5', tone.icon]" aria-hidden="true" />
        {{ signable ? t('settings.pages.modules.memory-long-term.recipes.signature.sign') : standing }}
      </template>
      <span :class="['i-mingcute:right-line', 'text-base', 'text-neutral-400 dark:text-neutral-500']" aria-hidden="true" />
    </span>
  </button>
</template>
