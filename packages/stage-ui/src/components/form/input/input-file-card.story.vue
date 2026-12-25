<script setup lang="ts">
import { InputFileCard } from '@proj-airi/ui'
import { ref } from 'vue'

const files = ref<File[]>([])
</script>

<template>
  <Story
    title="Input File Card"
    group="form"
  >
    <template #controls>
      <ThemeColorsHueControl />
    </template>

    <Variant id="default" title="Default">
      <InputFileCard v-model="files" />

      <div class="p-2">
        <div>
          File List
        </div>
        <ul>
          <li v-for="file in files" :key="file.name">
            <p>
              {{ file.name }}, {{ file.size }} bytes, {{ file.type }}
            </p>
          </li>
        </ul>
      </div>
    </Variant>
  </Story>
</template>
