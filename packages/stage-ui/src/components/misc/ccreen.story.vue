<script setup lang="ts">
import { Screen } from '@proj-airi/ui'
</script>

<template>
  <Story
    title="Screen"
    group="misc"
  >
    <Variant id="default" title="Default">
      <div class="p-2">
        <div
          :class="[
            'h-100 w-100',
            'outline-1 outline-red outline-offset-1 outline-solid',
          ]"
        >
          <Screen v-slot="{ width, height }">
            {{ `Screen size: ${width}x${height}` }}
          </Screen>
        </div>
      </div>
    </Variant>
  </Story>
</template>
