<script setup lang="ts">
import type { ChatComposerController } from '../composables/use-chat-composer'

import { storeToRefs } from 'pinia'
import { computed, useId, useTemplateRef } from 'vue'

import CommandMenuPopover from './command-menu-popover.vue'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'
import { useRecipesStore } from '../../../../stores/recipes'
import { NO_RECIPES, useCommandMenu } from '../composables/use-command-menu'

/**
 * The `/` menu of a chat composer: the rows of `useCommandMenu` for the draft of `composer`, above the composer field
 * in the slot. Every composer wires it the same way:
 *
 * - The field binds `attrs`, so assistive technology reads the menu as the list that the field controls, with its
 *   active row. The field stays a text box: a `textarea` takes no `combobox` role, and its text spans lines.
 * - The field passes each key to `keydown` first. It returns true for a key that the menu took, for example Enter on a
 *   row, so the composer skips its own handling of that key.
 * - The send of the composer calls `holdSend` first. It returns true when the send waits for a pick of the owner, and
 *   the menu then shows the recipes that share the code word.
 */
const props = defineProps<{
  composer: Pick<ChatComposerController<never>, 'draft' | 'command'>
}>()

defineSlots<{
  /** The composer field that the menu opens above. */
  default: (props: { attrs: Record<string, string | undefined>, keydown: (event: KeyboardEvent) => boolean }) => unknown
}>()

const { startable } = storeToRefs(useRecipesStore())
const { activeSessionId } = storeToRefs(useChatSessionStore())
const chat = useChatStore()
/**
 * The recipes whose code words the menu offers: the ones that the owner can start, in a session where the host starts
 * recipes with code words. It runs on each key, so it reads the task working set as the chat shows it, unreadable state
 * included, and the send reads the stored one again.
 */
const offered = computed(() => chat.takesCommands(activeSessionId.value) && !chat.taskContexts.enabled ? startable.value : NO_RECIPES)

const { open, items, active, choose, pick, holdSend, onKeydown } = useCommandMenu(props.composer, offered)
const listId = useId()
const popover = useTemplateRef<InstanceType<typeof CommandMenuPopover>>('popover')

const attrs = computed(() => ({
  'aria-autocomplete': 'list',
  'aria-haspopup': 'listbox',
  'aria-controls': open.value ? listId : undefined,
  'aria-activedescendant': open.value && items.value.length ? `${listId}-${active.value}` : undefined,
}))

/** A press on a row writes the recipe into the draft. The field keeps the focus, so the owner types on. */
function pickRow(index: number) {
  pick(index)
  popover.value?.focusField()
}

defineExpose({
  /** Stops a send that waits for a pick, and gives the focus back to the field, where the menu shows the recipes. */
  holdSend() {
    const held = holdSend()
    if (held)
      popover.value?.focusField()
    return held
  },
})
</script>

<template>
  <CommandMenuPopover
    ref="popover"
    :open="open"
    :items="items"
    :active="active"
    :list-id="listId"
    @pick="pickRow"
    @hover="choose"
  >
    <slot :attrs="attrs" :keydown="onKeydown" />
  </CommandMenuPopover>
</template>
