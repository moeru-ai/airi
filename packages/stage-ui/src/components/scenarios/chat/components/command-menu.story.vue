<script setup lang="ts">
import type { Recipe } from '@proj-airi/core-agent'

import type { ChatComposerCommand } from '../composables/use-chat-composer'

import { Input } from '@proj-airi/ui'
import { shallowRef } from 'vue'

import CommandMenuPopover from './command-menu-popover.vue'

import { useCommandMenu } from '../composables/use-command-menu'

function recipe(id: string, name: string, description: string, keywords: string[]): Recipe {
  return { id, name, description, instructions: 'Follow the steps.', keywords, source: 'user', enabled: true, approved: true }
}

/** The recipes that both menus offer. The menus read them with the filter and the highlight of the composer. */
const recipes = shallowRef<readonly Recipe[]>([
  recipe('user:gomoku', 'Gomoku', 'Play gomoku with the character on a 15 by 15 board.', ['/gomoku', '/play']),
  recipe('user:chess', 'Chess', 'Play chess with the character.', ['/chess', '/play']),
  recipe('user:water', 'Water log', 'Log each glass of water and show the total of today.', ['/water']),
  recipe('user:board-a', 'Quick board', 'Plays on a small board for a quick round.', ['/board']),
  recipe('user:board-b', 'Board league', 'Plays on a large board and keeps the score of each round.', ['/board']),
])

/** The owner types a code word: the code words that match, best first. */
const typingComposer = { draft: shallowRef('/p'), command: shallowRef<ChatComposerCommand>() }
const typingDraft = typingComposer.draft
const { open: typingOpen, items: typingItems, active: typingActive, choose: typingChoose, pick: typingPick, onKeydown: typingKeydown } = useCommandMenu(typingComposer, recipes)

/** Two recipes share a code word, so the menu lists both, and a pick writes the name of one after the code word. */
const sharedComposer = { draft: shallowRef('/board '), command: shallowRef<ChatComposerCommand>() }
const sharedDraft = sharedComposer.draft
const { open: sharedOpen, items: sharedItems, active: sharedActive, choose: sharedChoose, pick: sharedPick, onKeydown: sharedKeydown } = useCommandMenu(sharedComposer, recipes)
</script>

<template>
  <Story
    title="Chat Command Menu"
    group="chat"
    :layout="{ type: 'grid', width: 420, height: 320 }"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="typing"
      title="Code words while typing"
    >
      <div :class="['pt-64']">
        <CommandMenuPopover
          :open="typingOpen"
          :items="typingItems"
          :active="typingActive"
          @pick="typingPick"
          @hover="typingChoose"
        >
          <Input
            v-model="typingDraft"
            placeholder="Focus the field to open the menu"
            @keydown="typingKeydown"
          />
        </CommandMenuPopover>
      </div>
    </Variant>

    <Variant
      id="shared-word"
      title="Shared code word"
    >
      <div :class="['pt-40']">
        <CommandMenuPopover
          :open="sharedOpen"
          :items="sharedItems"
          :active="sharedActive"
          @pick="sharedPick"
          @hover="sharedChoose"
        >
          <Input
            v-model="sharedDraft"
            placeholder="Focus the field to open the menu"
            @keydown="sharedKeydown"
          />
        </CommandMenuPopover>
      </div>
    </Variant>
  </Story>
</template>
