import type { Recipe } from '@proj-airi/core-agent'
import type { Ref } from 'vue'

import { commandWordOf } from '@proj-airi/core-agent'
import { uniq } from 'es-toolkit'
import { storeToRefs } from 'pinia'
import { computed, ref, watch } from 'vue'

import { useRecipesStore } from '../../../../stores/recipes'

/** One row of the menu: a code word and the recipe that it starts. */
export interface CommandMenuRow {
  recipe: Recipe
  /** The code word in its standard form without the slash, as the owner types it after `/`. */
  word: string
}

/**
 * The `/` menu of a chat composer: the code words of the recipes that the owner can start, for the draft of now. The
 * menu opens while the draft is one line that starts with a slash, and it lists the code words that match what follows
 * it. A pick writes `/` and the code word into the draft, and the send starts its recipe (see `commandRecipeOf`).
 *
 * The composer keeps the focus in its text field. It passes each key to `onKeydown` first, which takes the keys of the
 * menu while it is open and no input method composes.
 */
export function useCommandMenu(draft: Ref<string>) {
  const { usable } = storeToRefs(useRecipesStore())
  /** The draft at the moment that the owner closed the menu. The menu stays closed until the owner edits the draft. */
  const dismissed = ref<string>()
  // An edit clears the close, so the menu opens again when the draft starts with `/` the next time.
  watch(draft, (value) => {
    if (value !== dismissed.value)
      dismissed.value = undefined
  })
  const active = ref(0)

  /** What the owner typed after the slash, or `undefined` while the draft is no command. */
  const query = computed(() => {
    const text = draft.value
    if (!text.startsWith('/') || text.includes('\n'))
      return undefined
    return text.slice(1).toLowerCase()
  })

  /**
   * The code words that match, best first: a code word that starts with the query, then one that holds it, then one of
   * a recipe whose name or description holds it. A draft with words after a whole code word matches nothing, so the
   * menu closes while the owner writes the rest of the message.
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
    return usable.value
      .filter(recipe => recipe.instructions.trim() || recipe.decision)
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

  /** Writes the code word of the row into the draft. The owner then types the rest of the message after it. */
  function pick(index = active.value) {
    const row = items.value[index]
    if (row)
      draft.value = `/${row.word} `
  }

  function dismiss() {
    dismissed.value = draft.value
  }

  /**
   * Takes the keys of the open menu: arrows move, Enter and Tab pick, and Escape closes. Returns whether it took the key,
   * so the composer skips its own handling, for example a send on Enter. Enter on a draft that already holds the active
   * code word in full goes to the composer and sends. While an input method composes, every key goes to it, also in Safari,
   * which ends the composition before the Enter that confirms it.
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
      case 'Tab':
        if (event.shiftKey || items.value[active.value]?.word.toLowerCase() === query.value)
          return false
        pick()
        break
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
