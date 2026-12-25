<script setup lang="ts">
import { FieldRange } from '@proj-airi/ui'
import { ref } from 'vue'

const minValue = ref(0)
const midValue = ref(0.5)
const maxValue = ref(1)
const customValue = ref(75)

function formatPercentage(value: number): string {
  return `${Math.round(value * 100)}%`
}
</script>

<template>
  <Story
    title="Field Range"
    group="form"
    :layout="{ type: 'grid', width: 320, height: 104 }"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="default-min"
      title="Default (min)"
    >
      <FieldRange
        v-model="minValue"
        :class="['p-2']"
        label="Minimum Value"
        description="Slider at minimum value"
      />
    </Variant>

    <Variant
      id="default-mid"
      title="Default (mid)"
    >
      <FieldRange
        v-model="midValue"
        :class="['p-2']"
        label="Medium Value"
        description="Slider at medium value"
      />
    </Variant>

    <Variant
      id="default-max"
      title="Default (max)"
    >
      <FieldRange
        v-model="maxValue"
        :class="['p-2']"
        label="Maximum Value"
        description="Slider at maximum value"
      />
    </Variant>

    <Variant
      id="custom-range"
      title="Custom Range"
    >
      <FieldRange
        v-model="customValue"
        :class="['p-2']"
        label="Custom Range"
        description="Slider with custom min, max, and step values"
        :min="0"
        :max="100"
        :step="5"
      />
    </Variant>

    <Variant
      id="formatted-value"
      title="Formatted Value"
    >
      <FieldRange
        v-model="midValue"
        :class="['p-2']"
        label="Formatted Value"
        description="Slider with custom value formatting"
        :format-value="formatPercentage"
      />
    </Variant>
  </Story>
</template>
