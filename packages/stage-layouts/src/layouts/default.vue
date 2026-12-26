<script setup lang="ts">
import { isStageTamagotchi } from '@proj-airi/stage-shared'
import { RouterView } from 'vue-router'

import HeaderLink from '../components/Layouts/HeaderLink.vue'
</script>

<template>
  <div
    :style="{
      paddingBottom: 'env(safe-area-inset-bottom, 0px)',
      paddingTop: 'env(safe-area-inset-top, 0px)',
      paddingRight: 'env(safe-area-inset-right, 0px)',
      paddingLeft: 'env(safe-area-inset-left, 0px)',
    }"
    class="h-full"
  >
    <!-- Header -->
    <div
      v-if="!isStageTamagotchi()"
      :class="[
        'w-full',
        'gap-2',
        'bg-$bg-color',
        'px-0 py-1',
        'md:px-3 md:py-3',
      ]"
    >
      <HeaderLink />
    </div>
    <!-- Content -->
    <div
      :class="[
        'h-[calc(100%-56px)]',
        'flex flex-col',
        'px-3 py-2',
        'md:px-5 md:py-5',
      ]"
    >
      <RouterView />
    </div>
  </div>
</template>
