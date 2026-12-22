import type { Ref } from 'vue'

import { nextTick, shallowRef } from 'vue'

/**
 * Opens a `TitleSearchField` in place of the title of a list, and gives the focus to it and back.
 *
 * @param field The search field, while it is open.
 * @param button The button that opens the field, while the title shows. It gets the focus when the field closes.
 * @param startsOpen Whether the field is open at first, for a list that opens with a search.
 */
export function useTitleSearch(
  field: Readonly<Ref<{ focus: () => void } | null>>,
  button: Readonly<Ref<{ focus: () => void } | null>>,
  startsOpen = false,
) {
  const open = shallowRef(startsOpen)

  async function show() {
    open.value = true
    await nextTick()
    field.value?.focus()
  }

  async function hide() {
    open.value = false
    await nextTick()
    button.value?.focus()
  }

  return { open, show, hide }
}
