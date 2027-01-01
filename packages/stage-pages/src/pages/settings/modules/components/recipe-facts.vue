<script setup lang="ts">
import type { RecipeSignatureView } from '@proj-airi/stage-ui/libs/recipe-signature'
import type { Recipe } from '@proj-airi/stage-ui/stores/recipes'

import { commandWordsOf } from '@proj-airi/core-agent'
import { Avatar } from '@proj-airi/ui'
import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import { useRecipeAuthors } from '../../../../composables/use-recipe-authors'
import { STANDING_TONES, useRecipeStandings } from './recipe-standings'

/** The facts of a recipe in the list. The first line has its author and its signature, and the second line its use. */
const props = defineProps<{
  recipe: Recipe
  /** Absent while this client shows no signatures. */
  view?: RecipeSignatureView
  /** A block has its own message under the facts, so the facts show no standing. */
  blocked: boolean
}>()

const KEYWORDS_SHOWN = 3

const { t } = useI18n()
const { nameOf, isOwn, avatarOf } = useRecipeAuthors()
const { labels, tones } = useRecipeStandings()

const sources = computed(() => ({
  user: t('settings.pages.modules.memory-long-term.recipes.sources.user'),
  model: t('settings.pages.modules.memory-long-term.recipes.sources.model'),
  imported: t('settings.pages.modules.memory-long-term.recipes.sources.imported'),
}))
const release = computed(() => props.view?.release)
/** Another person who signed the recipe. Only their recipes show an avatar, so the owner finds them in the list. */
const author = computed(() => isOwn(props.recipe, props.view) ? undefined : release.value?.author)
const maker = computed(() => {
  if (author.value)
    return nameOf(author.value)
  return sources.value[release.value ? 'user' : props.recipe.source]
})
const standing = computed(() => props.view && !props.blocked
  ? { label: labels.value[props.view.standing], ...STANDING_TONES[tones[props.view.standing]] }
  : undefined)

// The list counts and shows the code words that the owner can type, so a repeat or an empty word of an older version
// shows as nothing.
const words = computed(() => commandWordsOf(props.recipe.keywords))
const use = computed(() => [
  props.recipe.decision
    ? t('settings.pages.modules.memory-long-term.recipes.styles.decision')
    : t('settings.pages.modules.memory-long-term.recipes.styles.instructions'),
  props.recipe.background && t('settings.pages.modules.memory-long-term.recipes.background.tag'),
  words.value.length && t('settings.pages.modules.memory-long-term.recipes.keywords_summary', { words: words.value.slice(0, KEYWORDS_SHOWN).join(', ') })
  + (words.value.length > KEYWORDS_SHOWN ? ` +${words.value.length - KEYWORDS_SHOWN}` : ''),
].filter(Boolean).join(' · '))
</script>

<template>
  <div :class="['flex flex-col gap-0.5', 'text-[11px] leading-4', 'text-neutral-500 dark:text-neutral-400']">
    <span :class="['min-h-4.5 flex items-center']">
      <template v-if="!blocked && !recipe.approved">
        <span :class="['i-mingcute:shield-shape-line', 'me-1 shrink-0 text-xs']" aria-hidden="true" />
        <span :class="['shrink-0 whitespace-pre']">{{ `${t('settings.pages.modules.memory-long-term.recipes.pending_short')} · ` }}</span>
      </template>
      <Avatar v-if="author" :key="author.id" v-bind="avatarOf(author, false)" :class="['me-1.5 size-4 shrink-0 rounded-full']" />
      <span :class="['min-w-0 truncate', 'font-medium text-neutral-700 dark:text-neutral-200']">{{ maker }}</span>
      <span v-if="release" :class="['shrink-0 whitespace-pre']">{{ ` · ${t('settings.pages.modules.memory-long-term.recipes.signature.version', { version: release.version })}` }}</span>
      <template v-if="standing">
        <span :class="['shrink-0 whitespace-pre']">{{ ' · ' }}</span>
        <span v-if="standing.icon" :class="[standing.icon, 'me-0.5 shrink-0 text-xs']" aria-hidden="true" />
        <span :class="['shrink-0', standing.text]">{{ standing.label }}</span>
      </template>
    </span>
    <span :class="['truncate']">{{ use }}</span>
  </div>
</template>
