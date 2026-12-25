<script setup lang="ts">
import { ref } from 'vue'

import PropertyNumber from './property-number.vue'

const minValue = ref(0)
const midValue = ref(50)
const maxValue = ref(100)
</script>

<template>
  <Story title="Range" group="data-pane" :layout="{ type: 'grid', width: 500, height: 88 }">
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant id="default-min" title="Default (min)">
      <PropertyNumber v-model="minValue" class="w-full" />
    </Variant>

    <Variant id="default-mid" title="Default (mid)">
      <PropertyNumber v-model="midValue" class="w-full" />
    </Variant>

    <Variant id="default-max" title="Default (max)">
      <PropertyNumber v-model="maxValue" class="w-full" />
    </Variant>
  </Story>
</template>
