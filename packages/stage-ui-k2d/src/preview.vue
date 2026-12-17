<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { shallowRef } from 'vue'

import K2D from './components/scenes/k2d.vue'

const file = shallowRef<File>()
const paused = shallowRef(false)
const status = shallowRef('')

function select(event: Event) {
  const input = event.target
  if (!(input instanceof HTMLInputElement))
    return
  file.value = input.files?.[0]
  input.value = ''
  status.value = ''
  paused.value = false
}
</script>

<template>
  <main>
    <input type="file" accept=".k2d" @change="select">
    <template v-if="file">
      <button type="button" @click="paused = !paused">
        {{ paused ? '▶' : 'Ⅱ' }}
      </button>
      <button type="button" @click="file = undefined">
        ×
      </button>
      <output>{{ status }}</output>
      <K2D
        :file="file" :paused="paused"
        style="display: block; width: 100%; height: 85vh"
        @ready="status = String($event.layerCount)"
        @error="status = errorMessageFrom($event) ?? 'K2D_ERROR'"
      />
    </template>
  </main>
</template>
