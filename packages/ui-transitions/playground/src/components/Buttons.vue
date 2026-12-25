<script setup lang="ts">
import { RouterLink } from 'vue-router'

// Define route configurations
const routes = [
  { number: 1, path: '/' },
  { number: 2, path: '/transition-2' },
  { number: 3, path: '/transition-3' },
  { number: 4, path: '/transition-4' },
  { number: 5, path: '/transition-5' },
  { number: 6, path: '/transition-6' },
  { number: 7, path: '/transition-7' },
]
</script>

<template>
  <div
    :class="[
      'h-full w-full',
      'flex items-center justify-center',
    ]"
  >
    <div
      :class="[
        'grid grid-cols-3 gap-2',
        'w-full',
        'sm:(w-fit flex flex-row gap-2)',
      ]"
    >
      <RouterLink
        v-for="route in routes" :key="route.number" :to="route.path"
        :class="[
          'aspect-ratio-square w-auto',
          'flex items-center justify-center',
          'rounded-lg',
          'bg-neutral-100',
          'px-7 py-3',
          'transition-all duration-250 ease-in-out',
          'sm:aspect-ratio-unset',
          '[&.router-link-active]:bg-neutral-300 [&.router-link-active]:dark:bg-neutral-600',
          '[&.router-link-active]:hover:bg-neutral-400',
          '[&.router-link-active]:hover:dark:bg-neutral-500',
          'dark:bg-neutral-700',
          'hover:bg-neutral-200',
          'hover:dark:bg-neutral-600',
        ]"
      >
        <span>{{ route.number }}</span>
      </RouterLink>
    </div>
  </div>
</template>
