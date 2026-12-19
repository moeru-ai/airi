import type { Recipe } from '@proj-airi/core-agent'

import type { ChatComposerController } from './use-chat-composer'

import { commandOf, commandRecipeOf, commandRecipesOf, commandWordOf } from '@proj-airi/core-agent'
import { uniq } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useRecipesStore } from '../../../../stores/recipes'

/** One row of the menu: a code word and the recipe that it starts. */
export interface CommandMenuRow {
  recipe: Recipe
  /** The code word in its standard form without the slash, as the owner types it after `/`. */
  word: string
}

/**
 * The `/` menu of a chat composer: the code words of the recipes that the owner can start, for the draft of now, in a
 * session where the host starts recipes with code words. The menu has two states:
 * - While the owner types the code word after `/`, it lists the code words that match.
 * - While the draft starts with a code word that several recipes share and names none of them (see `commandRecipeOf`),
 *   it lists those recipes, and a send waits until the owner picks one.
 *
 * A pick writes `/` and the code word into the draft, with the name of the recipe when the code word is shared, and
 * keeps the text after it. It also binds the recipe to the draft (see `ChatComposerController.command`).
 *
 * The composer keeps the focus in its text field. It passes each key to `onKeydown` first, which takes the keys of the
 * menu while it is open and no input method composes, and it calls `holdSend` before a send.
 */
export function useCommandMenu(composer: Pick<ChatComposerController<never>, 'draft' | 'command'>) {
  const { draft, command: bound } = composer
  const { startable } = storeToRefs(useRecipesStore())
  const { activeSessionId } = storeToRefs(useChatSessionStore())
  const chat = useChatStore()
  /** The draft at the moment that the owner closed the menu. The menu stays closed until the owner edits the draft. */
  const dismissed = ref<string>()
  // An edit clears the close, so the menu opens again when the draft starts with `/` the next time.
  watch(draft, (value) => {
    if (value !== dismissed.value)
      dismissed.value = undefined
  })
  const active = ref(0)

  /** The code word at the start of the draft and the text after it, or `undefined` where no code word starts a recipe. */
  const typed = computed(() => {
    const command = commandOf(draft.value)
    return command && chat.startsRecipesByCommand(activeSessionId.value) ? command : undefined
  })

  /** The recipes whose code word is the whole code word at the start of the draft. */
  const exact = computed(() => typed.value?.word ? commandRecipesOf(startable.value, draft.value) : [])

  /** Whether the draft starts with a code word that several recipes share, and neither its text nor a pick names one. */
  const unresolved = computed(() => exact.value.length > 1
    && !commandRecipeOf(startable.value, draft.value)
    && !exact.value.some(recipe => recipe.id === bound.value?.recipeId))

  /** The code words of a recipe in their standard form, without the slash. */
  const wordsOf = (recipe: Recipe) => uniq(recipe.keywords.map(word => commandWordOf(word).slice(1)).filter(Boolean))

  /**
   * The rows of the menu. While the owner types the code word, the code words that match, best first: one that starts
   * with the typed text, then one that holds it, then one of a recipe whose name or description holds it. After the
   * code word, the recipes that share it while the draft names none of them, and no rows otherwise.
   */
  const items = computed<CommandMenuRow[]>(() => {
    const command = typed.value
    if (!command)
      return []
    const query = command.word.toLowerCase()
    if (command.rest)
      return unresolved.value ? exact.value.map(recipe => ({ recipe, word: wordsOf(recipe).find(word => word.toLowerCase() === query) ?? command.word })) : []
    const rankOf = ({ recipe, word }: CommandMenuRow) => {
      const lower = word.toLowerCase()
      if (lower.startsWith(query))
        return 0
      if (lower.includes(query))
        return 1
      return query && `${recipe.name} ${recipe.description}`.toLowerCase().includes(query) ? 2 : -1
    }
    return startable.value
      .flatMap(recipe => wordsOf(recipe).map(word => ({ recipe, word })))
      .map(row => ({ row, rank: rankOf(row) }))
      .filter(entry => entry.rank >= 0)
      .sort((left, right) => left.rank - right.rank)
      .map(entry => entry.row)
  })

  const open = computed(() => items.value.length > 0 && dismissed.value !== draft.value)
  watch(() => [typed.value?.word, unresolved.value], () => active.value = 0)

  function move(step: number) {
    const count = items.value.length
    if (count)
      active.value = (active.value + step + count) % count
  }

  function bind(row: CommandMenuRow) {
    bound.value = { recipeId: row.recipe.id, word: row.word }
  }

  /** Whether more than one recipe that the owner can start has this code word. */
  const isShared = (word: string) => commandRecipesOf(startable.value, `/${word}`).length > 1

  /**
   * Writes the code word of the row into the draft and binds its recipe. A shared code word gets the name of the recipe
   * after it. The text after the code word stays, and the owner then types on.
   */
  function pick(index = active.value) {
    const row = items.value[index]
    if (!row)
      return
    const name = isShared(row.word) ? ` ${row.recipe.name.trim()}` : ''
    draft.value = `/${row.word}${name}${typed.value?.rest || ' '}`
    bind(row)
  }

  function dismiss() {
    dismissed.value = draft.value
  }

  /**
   * Stops a send while the draft starts with a code word that several recipes share and names none of them. It picks
   * the active row instead, as Enter does, so the message names the recipe that the owner chose. Returns whether it
   * stopped the send.
   */
  function holdSend() {
    if (!unresolved.value)
      return false
    pick()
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
          bind(row)
          return false
        }
        pick()
        break
      }
      case 'Escape':
        dismiss()
        break
      default:
        return false
    }
    event.preventDefault()
    return true
  }

  return { open, items, active, pick, dismiss, holdSend, onKeydown }
}
