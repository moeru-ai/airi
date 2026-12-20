<script setup lang="ts">
import type { Recipe } from '@proj-airi/core-agent'

import type { CommandMenuRow } from '../composables/use-command-menu'

import { Input } from '@proj-airi/ui'
import { ref } from 'vue'

import CommandMenuPopover from './command-menu-popover.vue'

function recipe(id: string, name: string, description: string, keywords: string[]): Recipe {
  return { id, name, description, instructions: 'Follow the steps.', keywords, source: 'user', enabled: true, approved: true }
}

const gomoku = recipe('user:gomoku', 'Gomoku', 'Play gomoku with the character on a 15 by 15 board.', ['/gomoku', '/play'])
const chess = recipe('user:chess', 'Chess', 'Play chess with the character.', ['/chess', '/play'])
const water = recipe('user:water', 'Water log', 'Log each glass of water and show the total of today.', ['/water'])
const boardA = recipe('user:board-a', 'Board game', 'Plays on a small board for a quick round.', ['/board'])
const boardB = recipe('user:board-b', 'Board game', 'Plays on a large board and keeps the score of each round.', ['/board'])

/** The rows while the owner types `/p`: the code words that start with it, then the ones that hold it. */
const typingRows: readonly CommandMenuRow[] = [
  { recipe: gomoku, word: 'play' },
  { recipe: chess, word: 'play' },
  { recipe: water, word: 'water' },
]

/** The rows after a code word that two recipes with the same name share: each row shows its description. */
const sharedRows: readonly CommandMenuRow[] = [
  { recipe: boardA, word: 'board' },
  { recipe: boardB, word: 'board' },
]

const typingDraft = ref('/p')
const typingActive = ref(0)
const sharedDraft = ref('/board ')
const sharedActive = ref(0)

/** The highlighted row after a key, as the arrow keys of the composer move it. */
function moved(active: number, count: number, event: KeyboardEvent) {
  if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp')
    return active
  event.preventDefault()
  return (active + (event.key === 'ArrowDown' ? 1 : -1) + count) % count
}
</script>

<template>
  <Story
    title="Chat Command Menu"
    group="chat"
    :layout="{ type: 'grid', width: 420 }"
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
          :open="true"
          :items="typingRows"
          :active="typingActive"
          @pick="index => typingDraft = `/${typingRows[index]!.word} `"
          @hover="index => typingActive = index"
        >
          <Input
            v-model="typingDraft"
            placeholder="Focus the field to open the menu"
            @keydown="(event: KeyboardEvent) => typingActive = moved(typingActive, typingRows.length, event)"
          />
        </CommandMenuPopover>
      </div>
    </Variant>

    <Variant
      id="shared-name"
      title="Shared code word and name"
    >
      <div :class="['pt-40']">
        <CommandMenuPopover
          :open="true"
          :items="sharedRows"
          :active="sharedActive"
          @pick="index => sharedDraft = `/board ${sharedRows[index]!.recipe.name} `"
          @hover="index => sharedActive = index"
        >
          <Input
            v-model="sharedDraft"
            placeholder="Focus the field to open the menu"
            @keydown="(event: KeyboardEvent) => sharedActive = moved(sharedActive, sharedRows.length, event)"
          />
        </CommandMenuPopover>
      </div>
    </Variant>
  </Story>
</template>
