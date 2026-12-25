<script setup lang="ts">
import { ColorHueRange } from '@proj-airi/ui'
import { ref } from 'vue'

const minValue = ref(0)
const midValue = ref(50)
const maxValue = ref(100)
</script>

<template>
  <Story title="Color Hue Range" group="form" :layout="{ type: 'grid', width: 320, height: 56 }">
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant id="default-min" title="Default (min)">
      <ColorHueRange v-model="minValue" class="w-full" />
    </Variant>

    <Variant id="default-mid" title="Default (mid)">
      <ColorHueRange v-model="midValue" class="w-full" />
    </Variant>

    <Variant id="default-max" title="Default (max)">
      <ColorHueRange v-model="maxValue" class="w-full" />
    </Variant>
  </Story>
</template>
