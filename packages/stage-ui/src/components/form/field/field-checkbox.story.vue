<script setup lang="ts">
import { FieldCheckbox } from '@proj-airi/ui'
import { ref } from 'vue'

const checkedValue = ref(true)
const uncheckedValue = ref(false)
</script>

<template>
  <Story
    title="Field Checkbox"
    group="form"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant
      id="checked"
      title="Checked"
    >
      <FieldCheckbox
        v-model="checkedValue"
        label="Speaker Boost"
        description="Enhance speaker similarity"
      />
    </Variant>

    <Variant
      id="unchecked"
      title="Unchecked"
    >
      <FieldCheckbox
        v-model="uncheckedValue"
        label="Use High Quality"
        description="Use higher quality but slower processing"
      />
    </Variant>

    <Variant
      id="interactive"
      title="Interactive"
    >
      <FieldCheckbox
        v-model="checkedValue"
        label="Toggle Me"
        description="This checkbox can be toggled"
      />
      <div class="mt-4 text-sm">
        Current value: {{ checkedValue ? 'On' : 'Off' }}
      </div>
    </Variant>
  </Story>
</template>
