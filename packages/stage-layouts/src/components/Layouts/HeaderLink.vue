<script setup lang="ts">
import { useTheme } from '@proj-airi/ui'
import { RouterLink } from 'vue-router'

import LogoDark from '../../assets/logo-dark.svg'
import Logo from '../../assets/logo.svg'

const { isDark: dark } = useTheme()
</script>

<template>
  <RouterLink
    to="/"
    :class="[
      'w-max',
      'flex items-center gap-2',
      'px-2',
      'text-nowrap text-2xl',
      'outline-none',
    ]"
  >
    <template v-if="dark">
      <img :src="LogoDark" class="theme-colored h-8 w-8">
    </template>
    <template v-else>
      <img :src="Logo" class="theme-colored h-8 w-8">
    </template>
    <div class="font-quicksand translate-y-[2px] font-semibold">
      <span>AIRI</span>
    </div>
  </RouterLink>
</template>

<style scoped>
.theme-colored {
  filter: hue-rotate(calc(var(--chromatic-hue, 0) * 1deg));
}
</style>
