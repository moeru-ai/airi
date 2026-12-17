<script setup lang="ts">
import Preview from './preview.vue'
</script>

<template>
  <Story title="K2D" group="graphics">
    <Variant title="K2D1">
      <Preview />
    </Variant>
    <Variant id="shared-device" title="Shared device">
      <div :class="['grid grid-cols-2 gap-4']">
        <Preview />
        <Preview />
      </div>
    </Variant>
  </Story>
</template>
