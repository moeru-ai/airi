import type { Recipe } from '@proj-airi/core-agent'
import type { Ref } from 'vue'

import type { ChatComposerController } from './use-chat-composer'

import { bareCommandWordOf, commandOf, commandRecipesOf, leadingNameOf, selectCommandRecipe } from '@proj-airi/core-agent'
import { uniq } from 'es-toolkit'
import { computed, ref, watch } from 'vue'

/** The empty lists of the menu. One frozen value each, so a computed list that stays empty keeps its reference. */
export const NO_RECIPES: readonly Recipe[] = Object.freeze([])
const NO_ROWS: readonly CommandMenuRow[] = Object.freeze([])

/** One row of the menu: a code word and the recipe that it starts. */
export interface CommandMenuRow {
  recipe: Recipe
  /** The code word in its standard form without the slash, as the owner types it after `/`. */
  word: string
}

/**
 * The `/` menu of a chat composer: the code words of `startable`, for the draft of now. `ChatCommandMenu` passes the
 * recipes that the owner can start in a session where the host starts recipes with code words, and none elsewhere. The
 * menu has two states:
 * - While the owner types the code word after `/`, it lists the code words that match.
 * - While the draft starts with a code word that several recipes share and names none of them (see `selectCommandRecipe`),
 *   it lists those recipes, and a send waits until the owner picks one. Only a pick of the owner names the recipe.
 *
 * A pick writes `/` and the code word into the draft, with the name of the recipe when the code word is shared, and
 * keeps the text after it. It also binds the recipe to the draft (see `ChatComposerController.command`).
 *
 * The composer keeps the focus in its text field. It passes each key to `onKeydown` first, which takes the keys of the
 * menu while it is open and no input method composes, and it calls `holdSend` before a send.
 */
export function useCommandMenu(composer: Pick<ChatComposerController<never>, 'draft' | 'command'>, startable: Readonly<Ref<readonly Recipe[]>>) {
  const { draft, command: bound } = composer
  /** The draft at the moment that the owner closed the menu. The menu stays closed until the owner edits the draft. */
  const dismissed = ref<string>()
  /** Whether a send waits for a pick. The menu then lists only the recipes of the code word, until the owner edits the draft. */
  const holding = ref(false)
  // An edit clears the close and the wait, so the menu opens again when the draft starts with `/` the next time.
  watch(draft, (value) => {
    if (value !== dismissed.value)
      dismissed.value = undefined
    holding.value = false
  })
  const active = ref(0)
  /**
   * Whether the owner moved the highlight, with an arrow key or the pointer. A new list keeps such a row highlighted.
   * Otherwise the highlight stays on the first row, the best match of the draft.
   */
  let chosen = false

  /**
   * The code word at the start of the draft and the text after it, or `undefined` while no recipe can start. Spaces
   * before the code word do not count, as for the host.
   */
  const typed = computed(() => {
    const command = commandOf(draft.value.trimStart())
    return command && startable.value.length ? command : undefined
  })

  /** The recipes whose code word is the whole code word at the start of the draft. */
  const exact = computed(() => typed.value?.word ? commandRecipesOf(startable.value, draft.value) : NO_RECIPES)

  /** Whether the draft starts with a code word that several recipes share, and neither its text nor a pick names one. */
  const unresolved = computed(() => exact.value.length > 1
    && !exact.value.some(recipe => recipe.id === bound.value?.recipeId)
    && !selectCommandRecipe(exact.value, draft.value))

  /** The code words of a recipe in their standard form, without the slash. */
  const wordsOf = (recipe: Recipe) => uniq(recipe.keywords.map(bareCommandWordOf).filter(Boolean))

  /**
   * The rows of the menu. While the owner types the code word, the code words that match, best first: the typed code
   * word in full, then one that starts with it, then one that holds it, then one of a recipe whose name or description
   * holds it. After the code word, or while a send waits for a pick, the recipes that share the code word while the
   * draft names none of them, and no rows otherwise.
   */
  const items = computed<readonly CommandMenuRow[]>(() => {
    const command = typed.value
    if (!command)
      return NO_ROWS
    const query = command.word.toLowerCase()
    if (command.rest || holding.value)
      return unresolved.value ? exact.value.map(recipe => ({ recipe, word: wordsOf(recipe).find(word => word.toLowerCase() === query) ?? command.word })) : NO_ROWS
    const rankOf = ({ recipe, word }: CommandMenuRow) => {
      const lower = word.toLowerCase()
      if (lower === query)
        return 0
      if (lower.startsWith(query))
        return 1
      if (lower.includes(query))
        return 2
      return query && `${recipe.name} ${recipe.description}`.toLowerCase().includes(query) ? 3 : -1
    }
    return startable.value
      .flatMap(recipe => wordsOf(recipe).map(word => ({ recipe, word })))
      .map(row => ({ row, rank: rankOf(row) }))
      .filter(entry => entry.rank >= 0)
      .sort((left, right) => left.rank - right.rank)
      .map(entry => entry.row)
  })

  const open = computed(() => items.value.length > 0 && dismissed.value !== draft.value)
  // A new list keeps the highlight on the row that the owner moved to, found by its recipe and code word, so Enter and
  // Tab pick a row that the menu shows. Without such a row, the highlight goes to the first row of the new list.
  watch(items, (next, previous) => {
    const row = chosen ? previous[active.value] : undefined
    const index = row ? next.findIndex(entry => entry.recipe.id === row.recipe.id && entry.word === row.word) : -1
    chosen = index >= 0
    active.value = Math.max(index, 0)
  })

  /** Highlights a row that the owner chose, for example with the pointer. */
  function choose(index: number) {
    active.value = index
    chosen = true
  }

  function move(step: number) {
    const count = items.value.length
    if (count)
      choose((active.value + step + count) % count)
  }

  /** A shared code word starts no recipe alone, so a pick of it writes the recipe name after it. */
  const isShared = (word: string) => commandRecipesOf(startable.value, `/${word}`).length > 1

  /**
   * Writes the code word of the row into the draft and binds its recipe. A shared code word gets the name of the recipe
   * after it, in place of the name of another recipe with that code word. The rest of the text stays, and the owner
   * then types on.
   */
  function pick(index = active.value) {
    const row = items.value[index]
    if (!row)
      return
    const sharing = commandRecipesOf(startable.value, `/${row.word}`)
    const name = sharing.length > 1 ? row.recipe.name.trim() : undefined
    let rest = typed.value?.rest ?? ''
    // A whole name of a recipe with this code word goes, so the pick writes one name. A word that only starts like a
    // name is text of the owner and stays.
    const named = leadingNameOf(rest, sharing.map(recipe => recipe.name))
    if (named)
      rest = named.rest
    draft.value = `/${row.word}${name ? ` ${name}` : ''}${rest || ' '}`
    bound.value = { recipeId: row.recipe.id, word: row.word, ...(name ? { name } : {}) }
  }

  /**
   * Stops a send while the draft starts with a code word that several recipes share and names none of them. It opens
   * the menu on those recipes again and changes nothing, so only a pick of the owner names the recipe. The composer
   * gives the focus back to its field, where the menu shows. Returns whether it stopped the send.
   */
  function holdSend() {
    if (!unresolved.value)
      return false
    dismissed.value = undefined
    holding.value = true
    active.value = 0
    chosen = false
    return true
  }

  /**
   * Takes the keys of the open menu: arrows move, Enter and Tab pick, and Escape closes. Returns whether it took the key,
   * so the composer skips its own handling, for example a send on Enter. When the draft holds the code word of the active
   * row in full and no other recipe has that code word, the key binds the row and goes to the composer, so Enter sends.
   * While an input method composes, every key goes to it, also in Safari, which ends the composition before the Enter
   * that confirms it.
   */
  function onKeydown(event: KeyboardEvent) {
    if (!open.value || event.isComposing || event.keyCode === 229)
      return false
    switch (event.key) {
      case 'ArrowDown':
        move(1)
        break
      case 'ArrowUp':
        move(-1)
        break
      case 'Enter':
      case 'Tab': {
        if (event.shiftKey)
          return false
        const row = items.value[active.value]
        if (row && !unresolved.value && row.word.toLowerCase() === typed.value?.word.toLowerCase() && !isShared(row.word)) {
          bound.value = { recipeId: row.recipe.id, word: row.word }
          return false
        }
        pick()
        break
      }
      case 'Escape':
        // The menu stays closed for this draft, and opens again when the owner edits it.
        dismissed.value = draft.value
        break
      default:
        return false
    }
    event.preventDefault()
    return true
  }

  return { open, items, active, choose, pick, holdSend, onKeydown }
}
