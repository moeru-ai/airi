import type { Recipe } from '@proj-airi/core-agent'

import type { ChatComposerController } from './use-chat-composer'

import { commandOf, commandWordOf } from '@proj-airi/core-agent'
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
 * The `/` menu of a chat composer: the code words of the recipes that the owner can start, for the draft of now. The
 * menu opens while the draft is a `/` and a code word that the owner still types (see `commandOf`), in a session where
 * the host starts recipes with code words. It lists the code words that match. A pick writes `/` and the code word into
 * the draft and binds the recipe to it (see `ChatComposerController.command`), and the send starts that recipe.
 *
 * The composer keeps the focus in its text field. It passes each key to `onKeydown` first, which takes the keys of the
 * menu while it is open and no input method composes.
 */
export function useCommandMenu(composer: Pick<ChatComposerController<never>, 'draft' | 'command'>) {
  const { draft, command } = composer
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

  /**
   * The code word that the owner types after the slash, in lower case, or `undefined` while the draft is no command. A
   * character after the code word, such as a space, means that the owner writes the message now, so the menu closes.
   */
  const query = computed(() => {
    const typed = commandOf(draft.value)
    if (!typed || typed.rest || !chat.startsRecipesByCommand(activeSessionId.value))
      return undefined
    return typed.word.toLowerCase()
  })

  /**
   * The code words that match, best first: a code word that starts with the query, then one that holds it, then one of
   * a recipe whose name or description holds it.
   */
  const items = computed<CommandMenuRow[]>(() => {
    const typed = query.value
    if (typed === undefined)
      return []
    const rankOf = ({ recipe, word }: CommandMenuRow) => {
      const lower = word.toLowerCase()
      if (lower.startsWith(typed))
        return 0
      if (lower.includes(typed))
        return 1
      return typed && `${recipe.name} ${recipe.description}`.toLowerCase().includes(typed) ? 2 : -1
    }
    return startable.value
      .flatMap(recipe => uniq(recipe.keywords.map(word => commandWordOf(word).slice(1)).filter(Boolean)).map(word => ({ recipe, word })))
      .map(row => ({ row, rank: rankOf(row) }))
      .filter(entry => entry.rank >= 0)
      .sort((left, right) => left.rank - right.rank)
      .map(entry => entry.row)
  })

  const open = computed(() => items.value.length > 0 && dismissed.value !== draft.value)
  watch(query, () => active.value = 0)

  function move(step: number) {
    const count = items.value.length
    if (count)
      active.value = (active.value + step + count) % count
  }

  function bind(row: CommandMenuRow) {
    command.value = { recipeId: row.recipe.id, word: row.word }
  }

  /** Writes the code word of the row into the draft and binds its recipe. The owner then types the rest of the message after it. */
  function pick(index = active.value) {
    const row = items.value[index]
    if (!row)
      return
    draft.value = `/${row.word} `
    bind(row)
  }

  function dismiss() {
    dismissed.value = draft.value
  }

  /**
   * Takes the keys of the open menu: arrows move, Enter and Tab pick, and Escape closes. Returns whether it took the key,
   * so the composer skips its own handling, for example a send on Enter. When the draft holds the code word of the active
   * row in full and no other row has that code word, the key binds the row and goes to the composer, so Enter sends.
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
        const typed = query.value
        if (row && row.word.toLowerCase() === typed && items.value.filter(entry => entry.word.toLowerCase() === typed).length === 1) {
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

  return { open, items, active, pick, dismiss, onKeydown }
}
