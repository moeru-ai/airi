<script setup lang="ts">
import type { LoadedRecipeCards } from '@proj-airi/stage-ui/components/scenarios/chat'
import type { BubblePart } from '@proj-airi/stage-ui/libs/bubble-cards'
import type { RecipeFile } from '@proj-airi/stage-ui/libs/recipe-file'
import type { RecipeCase } from '@proj-airi/stage-ui/libs/recipe-signing-cloud'
import type { DecisionAction, Recipe } from '@proj-airi/stage-ui/stores/recipes'

import { commandWordsOf } from '@proj-airi/core-agent'
import { CardWall, ChatBubblePart, ChatRecipeCardsPreview } from '@proj-airi/stage-ui/components'
import { loadRecipeCards } from '@proj-airi/stage-ui/components/scenarios/chat'
import { useDownload } from '@proj-airi/stage-ui/composables/download'
import { useAnalytics } from '@proj-airi/stage-ui/composables/use-analytics'
import { useRecipeSignatures } from '@proj-airi/stage-ui/composables/use-recipe-signatures'
import { useSettingsSearchTarget } from '@proj-airi/stage-ui/composables/use-settings-search'
import { CardBodyFold } from '@proj-airi/stage-ui/libs/cards'
import { recipeContentOf } from '@proj-airi/stage-ui/libs/recipe-content'
import { readRecipeFile, recipeFileNameOf, recipeFileOf } from '@proj-airi/stage-ui/libs/recipe-file'
import { useCardRuntimeStore } from '@proj-airi/stage-ui/stores/chat/card-runtime'
import { useStickersStore } from '@proj-airi/stage-ui/stores/modules/stickers'
import { useRecipeSignaturesStore } from '@proj-airi/stage-ui/stores/recipe-signatures'
import { useRecipesStore } from '@proj-airi/stage-ui/stores/recipes'
import { useToolCardsStore } from '@proj-airi/stage-ui/stores/tool-cards'
import { REPLY_CARD_FREQUENCIES } from '@proj-airi/stage-ui/tools/draw-card'
import { RECIPE_ICONS } from '@proj-airi/stage-ui/tools/icons'
import { Alert, Button, Checkbox, FieldSelect, TRANSITION_VERTICAL_DURATION, TRANSITION_VERTICAL_EASING, TransitionVertical } from '@proj-airi/ui'
import { useFileDialog, usePreferredReducedMotion } from '@vueuse/core'
import { cloneDeep } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, nextTick, onUnmounted, ref, shallowRef, useTemplateRef, watch } from 'vue'
import { useI18n } from 'vue-i18n'
import { RouterLink, useRouter } from 'vue-router'
import { toast } from 'vue-sonner'

import { usePageViewHeight } from '../../../../composables/use-page-view-height'
import { useRecipeApproval } from '../../../../composables/use-recipe-approval'
import { useRecipeAuthors } from '../../../../composables/use-recipe-authors'
import { useRecipeStandings } from '../components/recipe-standings'
import { BUILTIN_RECIPES, recipeSearchKey } from '../memory-long-term-recipes.search'

/** Recipe types that the owner can write. */
type RecipeType = 'instructions' | 'decision'
type BuiltinId = typeof BUILTIN_RECIPES[number]['id']

const { t } = useI18n()
const typeDescriptions = computed(() => ({
  instructions: t('settings.pages.modules.memory-long-term.recipes.types.instructions.description'),
  decision: t('settings.pages.modules.memory-long-term.recipes.types.decision.description'),
}))
const typeTitles = computed(() => ({
  instructions: t('settings.pages.modules.memory-long-term.recipes.types.instructions.title'),
  decision: t('settings.pages.modules.memory-long-term.recipes.types.decision.title'),
}))
const sourceLabels = computed(() => ({
  user: t('settings.pages.modules.memory-long-term.recipes.sources.user'),
  model: t('settings.pages.modules.memory-long-term.recipes.sources.model'),
  imported: t('settings.pages.modules.memory-long-term.recipes.sources.imported'),
}))
const styleLabels = computed(() => ({
  instructions: t('settings.pages.modules.memory-long-term.recipes.styles.instructions'),
  decision: t('settings.pages.modules.memory-long-term.recipes.styles.decision'),
}))
const frequencyLabels = computed(() => ({
  low: t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.frequency-options.low'),
  medium: t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.frequency-options.medium'),
  high: t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.frequency-options.high'),
}))
const router = useRouter()
const recipesStore = useRecipesStore()
const { trackMemoryItemManaged, trackSettingsChanged } = useAnalytics()
const { recipes, blocked } = storeToRefs(recipesStore)
const signatures = useRecipeSignaturesStore()
const signatureViews = useRecipeSignatures(() => recipes.value)
const { nameOf, isOwn } = useRecipeAuthors()
const { labels: standingLabels } = useRecipeStandings()
const toolCards = useToolCardsStore()
const { replyCardsEnabled, replyCardFrequency, askQuestionsEnabled } = storeToRefs(toolCards)
const stickers = useStickersStore()
const { timers } = storeToRefs(useCardRuntimeStore())
const reducedMotion = usePreferredReducedMotion()

const addableTypes: RecipeType[] = ['instructions', 'decision']
const KEYWORDS_SHOWN = 3
/** The list motions of the page move an edge as `TransitionVertical` does. */
const EDGE_MOTION = { duration: TRANSITION_VERTICAL_DURATION, easing: TRANSITION_VERTICAL_EASING }

const TYPE_ICONS: Record<RecipeType, string> = RECIPE_ICONS

watch(replyCardFrequency, (newValue, previousValue) => {
  if (previousValue === undefined || newValue === previousValue)
    return
  trackSettingsChanged({
    setting_name: 'reply_card_frequency',
    previous_value: previousValue,
    new_value: newValue,
    source: 'settings',
  })
})

const frequencyOptions = computed(() => REPLY_CARD_FREQUENCIES.map(value => ({ value, label: frequencyLabels.value[value] })))

/** The examples of the built-in recipes, drawn as the chat draws them, in the language of the owner. */
const examples = computed(() => {
  const body = t('settings.pages.modules.memory-long-term.recipes.builtin.examples.card-body')
  // The program writes each text as a JSON string, so a quote in a translation stays inside its value.
  const program = `root = Card([Headline(${JSON.stringify(t('settings.pages.modules.memory-long-term.recipes.builtin.examples.card-headline'))}), Text(${JSON.stringify(body)})], ${JSON.stringify(t('settings.pages.modules.memory-long-term.recipes.builtin.examples.card-title'))}, "heart")`
  const question = t('settings.pages.modules.memory-long-term.recipes.builtin.examples.question')
  const sticker = stickers.entries[0]?.assetId
  const card: BubblePart = { id: 'example', kind: 'card', data: { program, text: body }, text: body }
  const choices: BubblePart = {
    id: 'example',
    kind: 'choices',
    data: {
      questions: [{
        header: t('settings.pages.modules.memory-long-term.recipes.builtin.examples.question-header'),
        question,
        options: [
          { label: t('settings.pages.modules.memory-long-term.recipes.builtin.examples.option-1') },
          { label: t('settings.pages.modules.memory-long-term.recipes.builtin.examples.option-2') },
          { label: t('settings.pages.modules.memory-long-term.recipes.builtin.examples.option-3') },
        ],
      }],
    },
    text: question,
  }
  const stickerPart: BubblePart | undefined = sticker ? { id: 'example', kind: 'sticker', data: { stickerId: sticker }, text: sticker } : undefined
  return { card, choices, sticker: stickerPart }
})

const BUILTIN_ICONS: Record<BuiltinId, string> = {
  'builtin:reply-cards': 'i-mingcute:layout-4-line',
  'builtin:questions': 'i-mingcute:question-line',
  'builtin:stickers': 'i-mingcute:sticker-line',
}

function exampleOf(id: BuiltinId): BubblePart | undefined {
  if (id === 'builtin:reply-cards')
    return examples.value.card
  if (id === 'builtin:questions')
    return examples.value.choices
  return examples.value.sticker
}

const choosingType = ref(false)

function typeOf(recipe: Recipe): RecipeType {
  return recipe.decision ? 'decision' : 'instructions'
}

/** Who made a signed recipe, with its version, and what the owner must know about the signature. */
function originOf(recipe: Recipe) {
  const view = signatureViews.value?.get(recipe.id)
  if (!view?.release)
    return [sourceLabels.value[recipe.source], ...(view?.standing === 'newer' ? [standingLabels.value.newer] : [])]
  const author = isOwn(recipe, view) ? sourceLabels.value.user : nameOf(view.release.author)
  const version = t('settings.pages.modules.memory-long-term.recipes.signature.version', { version: view.release.version })
  return [author, version, ...(view.standing === 'valid' ? [] : [standingLabels.value[view.standing]])]
}

/** The line in red under the facts: the recipe is blocked, or its signature is false. */
function dangerOf(recipe: Recipe) {
  const block = blocked.value.get(recipe.id)
  if (block)
    return t('settings.pages.modules.memory-long-term.recipes.blocked', { reason: block.reason })
  return signatureViews.value?.get(recipe.id)?.standing === 'invalid' ? standingLabels.value.invalid : undefined
}

/** One line of facts: type, source, background, and the keywords. */
function metaOf(recipe: Recipe) {
  const parts = [styleLabels.value[typeOf(recipe)]]
  parts.push(...originOf(recipe))
  if (recipe.background)
    parts.push(t('settings.pages.modules.memory-long-term.recipes.background.tag'))
  // The list counts and shows the code words that the owner can type, so a repeat or an empty word of an older version
  // shows as nothing.
  const words = commandWordsOf(recipe.keywords)
  if (words.length) {
    const extra = words.length - KEYWORDS_SHOWN
    parts.push(t('settings.pages.modules.memory-long-term.recipes.keywords_summary', { words: words.slice(0, KEYWORDS_SHOWN).join(', ') }) + (extra > 0 ? ` +${extra}` : ''))
  }
  return parts.join(' · ')
}

/** What one answer of a decision does, in the words of the editor. */
function actionText(action: DecisionAction | undefined) {
  if (!action)
    return t('settings.pages.modules.memory-long-term.recipes.decision.action.reply')
  if (action.kind === 'hint')
    return `${t('settings.pages.modules.memory-long-term.recipes.decision.action.hint')}: ${action.text}`
  if (action.kind === 'recipe')
    return `${t('settings.pages.modules.memory-long-term.recipes.decision.action.recipe')}: ${recipes.value.find(recipe => recipe.id === action.recipeId)?.name ?? action.recipeId}`
  return t('settings.pages.modules.memory-long-term.recipes.decision.action.stay_quiet')
}

/** The answers of a decision, with what each one does. */
function answersOf(decision: NonNullable<Recipe['decision']>) {
  const { question, actions } = decision
  if (question.type === 'noul') {
    return [
      { label: t('settings.pages.modules.memory-long-term.recipes.decision.yes'), meaning: question.criteria.true, action: actionText(actions.true) },
      { label: t('settings.pages.modules.memory-long-term.recipes.decision.no'), meaning: question.criteria.false, action: actionText(actions.false) },
    ]
  }
  return Object.entries(question.criteria).map(([key, meaning], index) => ({ label: String(index + 1), meaning, action: actionText(actions[key]) }))
}

// A deleted recipe keeps its place until the page closes, with a line that says it is gone, as a deleted tool card does.
const deleted = ref<ReadonlyMap<string, string>>(new Map())
/** Every recipe the page has shown, in the order it came. A deleted one keeps its place in this order. */
const seen = ref<string[]>([])
// A new version that waits for approval shows inside the cell of its recipe, so it takes no place of its own.
watch(() => recipes.value.filter(recipe => !recipe.replaces).map(recipe => recipe.id), (ids) => {
  const known = new Set(seen.value)
  seen.value = [...seen.value, ...ids.filter(id => !known.has(id))]
}, { immediate: true })

const items = computed(() => [
  ...BUILTIN_RECIPES.map(recipe => recipe.id),
  ...seen.value.filter(id => deleted.value.has(id) || recipes.value.some(recipe => recipe.id === id)),
])
const builtinOf = (id: string) => BUILTIN_RECIPES.find(recipe => recipe.id === id)
const recipeOf = (id: string) => recipes.value.find(recipe => recipe.id === id)
/** The new version of a recipe that waits for approval. The owner approves it on its edit page. */
const newVersionOf = (id: string) => recipes.value.find(recipe => recipe.replaces === id)

/** The loaded cards of each recipe that the wall drew, until the page closes. */
const previews = new Map<string, LoadedRecipeCards>()
let closed = false

/** Loads the script of a recipe before the wall draws it, so its preview has its height from the first frame. */
async function prepareCard(id: string) {
  const recipe = recipeOf(id)
  if (!recipe?.cards?.length)
    return
  const loaded = await loadRecipeCards(recipe)
  if (closed)
    loaded.dispose()
  else
    previews.set(id, loaded)
}
onUnmounted(() => {
  closed = true
  previews.forEach(loaded => loaded.dispose())
})

const searchTarget = useSettingsSearchTarget()
/** The recipe that a search result names. The wall draws up to it. */
const searchedItem = computed(() => items.value.find(item => searchTarget.value.keys.includes(recipeSearchKey(item))))

// A long preview folds to half of the visible page and shows at most the visible page in full, as on the Tool Cards page.
const root = useTemplateRef<HTMLElement>('root')
const viewHeight = usePageViewHeight(() => root.value)

function editRecipe(id: string) {
  void router.push(`/settings/modules/memory-long-term-recipes/${encodeURIComponent(id)}`)
}

function addRecipe(type: RecipeType) {
  choosingType.value = false
  void router.push({ path: '/settings/modules/memory-long-term-recipes/new', query: { type } })
}

// The approve button turns into the switch of the recipe in place: it narrows to the switch, its label fades, and the
// thumb shows on the right. The recipe saves its approval when the button has become the switch.
const approvingId = ref<string>()
const approveRecipe = useRecipeApproval()

async function approve(recipe: Recipe, event: MouseEvent) {
  // The approval holds for the version on the row at the click. Another version that comes during the motion stays.
  const shown = cloneDeep(recipeContentOf(recipe))
  const button = event.currentTarget as HTMLElement
  if (reducedMotion.value !== 'reduce') {
    button.style.width = `${button.offsetWidth}px`
    await new Promise(resolve => requestAnimationFrame(resolve))
    approvingId.value = recipe.id
    await new Promise(resolve => setTimeout(resolve, TRANSITION_VERTICAL_DURATION))
  }
  await approveRecipe(recipe, shown)
  approvingId.value = undefined
}

// The first press on Delete arms it as the confirmation, and a second press deletes. A mouse that leaves the button
// disarms it, and so does a loss of focus. A touch leaves the button after each tap, so only focus disarms a touch.
const armedId = ref<string>()

function disarm(id: string) {
  if (armedId.value === id)
    armedId.value = undefined
}

async function remove(recipe: Recipe, event: MouseEvent) {
  if (armedId.value !== recipe.id) {
    armedId.value = recipe.id
    return
  }
  armedId.value = undefined
  // The recipe gives its place to the line of a deleted recipe. The bottom edge of the place moves to the height of the line.
  const slot = (event.currentTarget as HTMLElement | null)?.closest<HTMLElement>('[data-recipe-cell]')
  const from = slot?.offsetHeight
  deleted.value = new Map([...deleted.value, [recipe.id, recipe.name]])
  await nextTick()
  if (slot && from !== undefined && reducedMotion.value !== 'reduce') {
    slot.style.overflow = 'hidden'
    slot.animate([{ height: `${from}px` }, { height: `${slot.offsetHeight}px` }], EDGE_MOTION)
      .finished
      .finally(() => slot.style.overflow = '')
  }
  await recipesStore.remove(recipe.id)
  trackMemoryItemManaged({ item_type: 'recipe', action: 'deleted' })
}

// A recipe file carries what a recipe does. It comes in unapproved and off, like a proposal of the character.
const recipeFiles = useFileDialog({ accept: '.json,application/json', multiple: false, reset: true })
const importing = ref(false)
/** A file with what the recipe keeps of it after the import. */
interface ReadFile { file: RecipeFile, name: string, kept: Pick<Recipe, 'signed' | 'file'> }
/** A file that waits for a decision of the owner, or that a block refuses. */
const heldFile = shallowRef<ReadFile & ({ state: 'changed' | 'invalid' } | { state: 'blocked', block: RecipeCase })>()

recipeFiles.onChange(async (files) => {
  const file = files?.[0]
  if (!file)
    return
  heldFile.value = undefined
  const read = readRecipeFile(await file.text(), new Set(recipes.value.map(item => item.id)))
  if (!read) {
    toast.error(t('settings.pages.modules.memory-long-term.recipes.import_invalid'))
    return
  }
  importing.value = true
  const { standing, kept, block } = await signatures.inspect(read).finally(() => importing.value = false)
  const held = { file: read, name: read.recipe.name, kept }
  if (block)
    heldFile.value = { ...held, state: 'blocked', block }
  else if (signatures.available && (standing === 'changed' || standing === 'invalid'))
    heldFile.value = { ...held, state: standing }
  else
    await importFile(held)
})

async function importFile({ file, name, kept }: ReadFile) {
  // The list of harmful recipes can change while the file waits for the owner.
  const block = await signatures.blockOf(file)
  heldFile.value = block && { file, name, kept, state: 'blocked', block }
  if (block)
    return
  // No two recipes share a name, so a file whose recipe has the name of another one comes in as `name 2`.
  const proposal = await recipesStore.propose(file.recipe, 'imported', kept)
  if (proposal)
    toast.success(t('settings.pages.modules.memory-long-term.recipes.import_done', { name: proposal.name }))
}

/** The texts of the held file. They stay while the notice folds away. */
const heldNotice = computed<{ tone: 'warning' | 'danger', title: string, text: string } | undefined>((before) => {
  if (!heldFile.value)
    return before
  const held = heldFile.value
  const { state, name } = held
  if (held.state === 'blocked')
    return { tone: 'danger', title: t('settings.pages.modules.memory-long-term.recipes.import_blocked', { name }), text: t('settings.pages.modules.memory-long-term.recipes.signature.reason', { reason: held.block.reason, id: held.block.caseId }) }
  if (state === 'invalid')
    return { tone: 'danger', title: t('settings.pages.modules.memory-long-term.recipes.import_invalid_signature.title', { name }), text: t('settings.pages.modules.memory-long-term.recipes.import_invalid_signature.description') }
  return { tone: 'warning', title: t('settings.pages.modules.memory-long-term.recipes.import_changed.title', { name }), text: t('settings.pages.modules.memory-long-term.recipes.import_changed.description') }
})

async function exportRecipe(recipe: Recipe) {
  useDownload(new Blob([await recipeFileOf(recipe, signatures.judge)], { type: 'application/json' }), recipeFileNameOf(recipe.name)).download()
}

async function toggleRecipeEnabled(id: string, value: boolean) {
  await recipesStore.setEnabled(id, value)
  trackMemoryItemManaged({ item_type: 'recipe', action: 'toggled' })
}
</script>

<template>
  <div ref="root" :class="['flex flex-col', 'gap-4']">
    <div :class="['flex flex-wrap items-start justify-between', 'gap-3']">
      <p :class="['min-w-0 flex-1', 'text-sm', 'text-neutral-500 dark:text-neutral-400']">
        {{ t('settings.pages.modules.memory-long-term.recipes.description') }}
      </p>
      <!-- The hover outline grows 4px past the buttons, so they keep that space inside the page edge. -->
      <div :class="['m-1 flex flex-wrap gap-2']">
        <Button size="sm" icon="i-mingcute:alarm-2-line" :label="t('settings.pages.modules.memory-long-term.recipes.timers.button', { count: timers.length }, timers.length)" @click="router.push('/settings/modules/memory-long-term-recipes/timers')" />
        <Button size="sm" icon="i-mingcute:file-import-line" :label="t('settings.pages.modules.memory-long-term.recipes.import_button')" :loading="importing" @click="recipeFiles.open()" />
        <Button size="sm" variant="primary" icon="i-mingcute:add-circle-line" :label="t('settings.pages.modules.memory-long-term.recipes.add_button')" @click="choosingType = !choosingType" />
      </div>
    </div>

    <!-- Add flow: choose a type, then its edit page opens. -->
    <div v-if="choosingType" :class="['grid grid-cols-1 sm:grid-cols-2', 'gap-3']">
      <button
        v-for="type in addableTypes"
        :key="type"
        type="button"
        :class="[
          'flex items-start', 'gap-3', 'text-left',
          'rounded-xl', 'p-3',
          'bg-neutral-100 dark:bg-neutral-800',
          'border-2 border-transparent', 'transition-colors duration-200',
          'hover:border-primary-300 dark:hover:border-primary-500/60',
          'outline-none focus-visible:border-primary-400',
        ]"
        @click="addRecipe(type)"
      >
        <span :class="[TYPE_ICONS[type], 'shrink-0 text-xl', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
        <span :class="['flex flex-col', 'gap-0.5']">
          <span :class="['text-sm font-medium']">{{ typeTitles[type] }}</span>
          <span :class="['text-xs', 'text-neutral-500 dark:text-neutral-400']">{{ typeDescriptions[type] }}</span>
        </span>
      </button>
    </div>

    <!-- The gap of the page is inside the notice, so the edge of the notice moves the wall with it. -->
    <div :class="['-mt-4']">
      <TransitionVertical :duration="reducedMotion === 'reduce' ? 0 : TRANSITION_VERTICAL_DURATION">
        <div v-if="heldFile && heldNotice">
          <div :class="['pt-4']">
            <!-- On a narrow page, the buttons wrap under the text. -->
            <Alert :tone="heldNotice.tone" :title="heldNotice.title" actions-placement="end" live="polite" :class="['flex-wrap', '[&>div:nth-child(2)]:basis-48', '[&>div:last-child]:ml-auto']">
              {{ heldNotice.text }}
              <template #actions>
                <Button size="sm" :label="heldFile.state === 'blocked' ? t('settings.pages.modules.memory-long-term.recipes.import_close') : t('settings.pages.modules.memory-long-term.recipes.cancel')" @click="heldFile = undefined" />
                <Button v-if="heldFile.state !== 'blocked'" size="sm" variant="primary" :label="t('settings.pages.modules.memory-long-term.recipes.import_anyway')" @click="importFile(heldFile)" />
              </template>
            </Alert>
          </div>
        </div>
      </TransitionVertical>
    </div>

    <!-- The first frame of a cell names its author, so the wall waits for the signatures. -->
    <CardWall v-if="viewHeight && (signatureViews || !signatures.available)" v-slot="{ item }" :items="items" :prepare="prepareCard" :reach="searchedItem">
      <section
        data-recipe-cell
        :data-settings-search="recipeSearchKey(item)"
        :aria-label="builtinOf(item) ? builtinOf(item)!.title(t) : (recipeOf(item)?.name ?? deleted.get(item))"
        :class="['rounded-xl', 'bg-neutral-100 dark:bg-neutral-800', 'px-3 pt-3']"
      >
        <Transition
          enter-active-class="transition-opacity duration-150 ease-linear motion-reduce:transition-none"
          enter-from-class="opacity-0"
          leave-active-class="absolute inset-x-0 top-0 transition-opacity duration-150 ease-linear motion-reduce:transition-none"
          leave-to-class="opacity-0"
        >
          <p v-if="deleted.has(item)" :key="`${item}-deleted`" :class="['pb-3', 'text-xs', 'text-neutral-500 dark:text-neutral-400']">
            {{ t('settings.pages.modules.memory-long-term.recipes.deleted', { name: deleted.get(item) }) }}
          </p>

          <!-- A built-in recipe: its switch or its library, its setting, and its example. -->
          <div v-else-if="builtinOf(item)" :key="`${item}-builtin`" :class="['flex flex-col', 'gap-2', 'pb-3']">
            <div :class="['min-h-7 flex items-center gap-1.5', 'text-sm font-medium']">
              <span :class="[BUILTIN_ICONS[item as BuiltinId], 'shrink-0 text-base', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
              <span :class="['min-w-0 flex-1 truncate']">{{ builtinOf(item)!.title(t) }}</span>
              <Checkbox v-if="item === 'builtin:reply-cards'" v-model="replyCardsEnabled" :aria-label="t('settings.pages.modules.memory-long-term.recipes.enabled', { name: builtinOf(item)!.title(t) })" />
              <Checkbox v-else-if="item === 'builtin:questions'" v-model="askQuestionsEnabled" :aria-label="t('settings.pages.modules.memory-long-term.recipes.enabled', { name: builtinOf(item)!.title(t) })" />
              <RouterLink
                v-else
                to="/settings/modules/stickers"
                :class="[
                  'flex items-center gap-0.5', 'rounded-lg', 'py-1 pl-2 pr-1',
                  'text-xs font-normal', 'text-neutral-500 dark:text-neutral-400',
                  'transition-colors duration-150', 'hover:bg-neutral-200 hover:text-neutral-800 dark:hover:bg-neutral-700 dark:hover:text-neutral-100',
                ]"
              >
                {{ t('settings.pages.modules.memory-long-term.recipes.builtin.stickers.library') }}
                <span :class="['i-mingcute:right-line', 'text-sm']" aria-hidden="true" />
              </RouterLink>
            </div>
            <span :class="['-mt-1.5', 'text-[11px]', 'text-neutral-500 dark:text-neutral-400']">{{ t('settings.pages.modules.memory-long-term.recipes.builtin.source') }}</span>
            <p :class="['text-xs', 'text-neutral-700 dark:text-neutral-300']">
              {{ builtinOf(item)!.description(t) }}
            </p>
            <div v-if="item === 'builtin:reply-cards'" :class="['rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2']">
              <FieldSelect
                v-model="replyCardFrequency"
                :disabled="!replyCardsEnabled"
                :label="t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.frequency')"
                :description="t('settings.pages.modules.memory-long-term.recipes.builtin.reply-cards.frequency-description')"
                :options="frequencyOptions"
                layout="horizontal"
              />
            </div>
            <CardBodyFold v-if="exampleOf(item as BuiltinId)" :folded-height="Math.round(viewHeight / 2)" :shown-height="viewHeight">
              <ChatBubblePart :part="exampleOf(item as BuiltinId)!" :place="{ partId: 'example' }" />
            </CardBodyFold>
          </div>

          <!-- A recipe of the owner or the character. -->
          <div v-else-if="recipeOf(item)" :key="`${item}-recipe`" :class="['flex flex-col', 'gap-2', 'pb-3']">
            <div :class="['min-h-7 flex items-center gap-1.5', 'text-sm font-medium']">
              <span :class="[TYPE_ICONS[typeOf(recipeOf(item)!)], 'shrink-0 text-base', 'text-primary-500 dark:text-primary-400']" aria-hidden="true" />
              <span :class="['min-w-0 flex-1 truncate']">{{ recipeOf(item)!.name }}</span>
              <!-- A blocked recipe does not run, so it has no switch and takes no approval. -->
              <Checkbox
                v-if="!blocked.has(item) && recipeOf(item)!.approved"
                :model-value="recipeOf(item)!.enabled"
                :aria-label="t('settings.pages.modules.memory-long-term.recipes.enabled', { name: recipeOf(item)!.name })"
                @update:model-value="value => toggleRecipeEnabled(item, value)"
              />
              <!-- The approve button narrows into the switch, with the thumb on the right, before the switch takes its place. -->
              <button
                v-else-if="!blocked.has(item)"
                type="button"
                :class="[
                  'relative shrink-0 overflow-hidden', 'h-7', 'text-xs font-medium',
                  'transition-[width,border-radius,background-color,padding] duration-250 ease-in-out motion-reduce:transition-none',
                  approvingId === item
                    ? '!w-12.5 rounded-full px-0 bg-primary-400 dark:bg-primary-400/80'
                    : 'rounded-lg px-2.5 bg-neutral-900 text-white hover:bg-neutral-700 dark:bg-neutral-100 dark:text-neutral-900 dark:hover:bg-neutral-300',
                ]"
                @click="event => approve(recipeOf(item)!, event)"
              >
                <span :class="['transition-opacity duration-120 ease-linear', approvingId === item ? 'opacity-0' : '']">{{ t('settings.pages.modules.memory-long-term.recipes.approve') }}</span>
                <span
                  aria-hidden="true"
                  :class="[
                    'absolute right-0.5 top-0.5', 'size-6', 'rounded-full bg-white',
                    'transition-[opacity,transform] duration-250 ease-in-out',
                    approvingId === item ? 'opacity-100 scale-100' : 'opacity-0 scale-40',
                  ]"
                />
              </button>
            </div>
            <span :class="['-mt-1.5 flex items-center gap-1', 'text-[11px]', 'text-neutral-500 dark:text-neutral-400']">
              <template v-if="!blocked.has(item) && !recipeOf(item)!.approved">
                <span :class="['i-mingcute:shield-shape-line', 'shrink-0 text-xs']" aria-hidden="true" />
                <span :class="['shrink-0']">{{ t('settings.pages.modules.memory-long-term.recipes.pending_short') }} ·</span>
              </template>
              <span :class="['min-w-0 truncate']">{{ metaOf(recipeOf(item)!) }}</span>
            </span>
            <span v-if="dangerOf(recipeOf(item)!)" :class="['-mt-1 flex items-start gap-1', 'text-xs font-medium', 'text-red-600 dark:text-red-400']">
              <span :class="['i-mingcute:close-circle-fill', 'mt-px shrink-0 text-sm']" aria-hidden="true" />
              <span :class="['min-w-0 break-words']">{{ dangerOf(recipeOf(item)!) }}</span>
            </span>
            <!-- The new version opens on its edit page, where the owner reads it and approves it. -->
            <button
              v-if="!blocked.has(item) && newVersionOf(item)"
              type="button"
              :class="[
                '-mt-1 self-start flex items-center gap-1', 'text-xs font-medium',
                'text-red-600 dark:text-red-400', 'transition-colors duration-150', 'hover:text-red-700 dark:hover:text-red-300',
              ]"
              @click="editRecipe(newVersionOf(item)!.id)"
            >
              {{ t('settings.pages.modules.memory-long-term.recipes.new_version') }}
              <span :class="['i-mingcute:right-line', 'text-sm']" aria-hidden="true" />
            </button>
            <p v-if="recipeOf(item)!.description" :class="['text-xs', 'text-neutral-700 dark:text-neutral-300']">
              {{ recipeOf(item)!.description }}
            </p>
            <div :class="['flex flex-wrap items-center', 'gap-1.5']">
              <Button size="sm" icon="i-mingcute:edit-2-line" :label="t('settings.pages.modules.memory-long-term.recipes.edit')" @click="editRecipe(item)" />
              <Button v-if="!blocked.has(item)" size="sm" icon="i-mingcute:file-export-line" :label="t('settings.pages.modules.memory-long-term.recipes.export')" @click="exportRecipe(recipeOf(item)!)" />
              <Button
                size="sm"
                :class="['ms-auto', armedId === item ? 'font-semibold text-red-500! dark:text-red-400!' : '']"
                :icon="armedId === item ? 'i-mingcute:delete-2-fill' : 'i-mingcute:delete-2-line'"
                :label="armedId === item ? t('settings.pages.modules.memory-long-term.recipes.remove_confirm') : t('settings.pages.modules.memory-long-term.recipes.remove')"
                @click="(event: MouseEvent) => remove(recipeOf(item)!, event)"
                @pointerleave="(event: PointerEvent) => event.pointerType === 'mouse' && disarm(item)"
                @blur="disarm(item)"
              />
            </div>
            <CardBodyFold :folded-height="Math.round(viewHeight / 2)" :shown-height="viewHeight">
              <ChatRecipeCardsPreview
                v-if="recipeOf(item)!.cards?.length"
                :source="{ id: item, module: recipeOf(item)!.module, cards: recipeOf(item)!.cards! }"
                :loaded="previews.get(item)"
              />
              <div v-else-if="recipeOf(item)!.decision" :class="['flex flex-col', 'gap-1', 'rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2', 'text-xs', 'text-neutral-700 dark:text-neutral-300']">
                <p>{{ recipeOf(item)!.decision!.question.instructions }}</p>
                <p v-for="answer in answersOf(recipeOf(item)!.decision!)" :key="answer.label" :class="['flex items-center gap-1.5']">
                  <span :class="['font-medium']">{{ answer.label }}</span>
                  <span>{{ answer.meaning }}</span>
                  <span :class="['i-tabler:arrow-right', 'shrink-0', 'text-neutral-400']" aria-hidden="true" />
                  <span>{{ answer.action }}</span>
                </p>
              </div>
              <p v-else :class="['rounded-lg', 'bg-white dark:bg-neutral-900/60', 'px-3 py-2', 'text-xs leading-relaxed whitespace-pre-wrap', 'text-neutral-700 dark:text-neutral-300']">
                {{ recipeOf(item)!.instructions }}
              </p>
            </CardBodyFold>
          </div>
        </Transition>
      </section>
    </CardWall>
  </div>
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.modules.memory-long-term.recipes.title
  subtitleKey: settings.pages.memory.title
  stageTransition:
    name: slide
</route>
