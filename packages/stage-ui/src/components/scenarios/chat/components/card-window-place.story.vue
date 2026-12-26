<script setup lang="ts">
import type { CardWindows } from '../../../../libs/bubble-cards/card-windows'
import type { CardViewState } from '../../../../libs/cards/view-state'

import { computed, provide, shallowReactive } from 'vue'

import CardView from '../../../../libs/cards/card-view.vue'
import CardWindowPlace from './card-window-place.vue'

import { cardPlaceKey } from '../../../../libs/bubble-cards/card-ledger'
import { cardRepliesKey } from '../../../../libs/cards/replies'
import { useCardRuntimeStore } from '../../../../stores/chat/card-runtime'

const program = [
  'root = Card([tabs, budget], "Weekend trip", "map-pin")',
  'tabs = Tabs([Tab("Saturday", [Text("Take the train at 9:10.")]), Tab("Sunday", [Text("Visit the harbor market.")])])',
  'budget = Input("Budget", "Our budget is {} euros.")',
].join('\n')
const part = { id: 'trip', kind: 'card', data: { program }, text: 'Weekend trip' }
const placeOf = (messageId: string) => ({ sessionId: 'story', messageId, partId: part.id })
const waiting = placeOf('waiting')

/** Card windows in memory. The card leaves the chat once `open` resolves. */
function windowsOf(open: () => Promise<void>, startsOut: string[] = []): CardWindows {
  const out = shallowReactive(new Set(startsOut))
  const views = shallowReactive(new Map<string, CardViewState>())
  return {
    out,
    views,
    prepare: () => {},
    open: async (home, _size, view) => {
      await open()
      views.set(cardPlaceKey(home), shallowReactive(new Map(view)))
      out.add(cardPlaceKey(home))
    },
    close: home => out.delete(cardPlaceKey(home)),
    keepView: () => {},
  }
}

async function opens() {}
const states = [
  { id: 'move', title: 'Moves to the desktop and back', place: placeOf('move'), windows: windowsOf(opens) },
  { id: 'opening', title: 'Window opens', place: placeOf('opening'), windows: windowsOf(() => new Promise(() => {})) },
  { id: 'failed', title: 'Window did not open', place: placeOf('failed'), windows: windowsOf(() => Promise.reject(new Error('No card draws the part'))) },
  { id: 'waiting', title: 'Waits for approval on the desktop', place: waiting, windows: windowsOf(opens, [cardPlaceKey(waiting)]) },
  { id: 'streaming', title: 'Reply still streams', place: placeOf('streaming'), windows: windowsOf(opens), streaming: true },
]

useCardRuntimeStore().held[cardPlaceKey(waiting)] = { id: 'question', kind: 'network', purpose: 'Read the train times' }
provide(cardRepliesKey, { send: async () => true, disabled: computed(() => false) })
</script>

<template>
  <Story title="Card Window Place" group="chat">
    <Variant v-for="state in states" :id="state.id" :key="state.id" :title="state.title">
      <div :class="['max-w-md p-4']">
        <CardWindowPlace :windows="state.windows" :part="part" :place="state.place" :streaming="state.streaming" drawn>
          <CardView :program="program" />
        </CardWindowPlace>
      </div>
    </Variant>
  </Story>
</template>
