<script setup lang="ts">
import { useTheme } from '@proj-airi/ui'
import { RouterLink, RouterView } from 'vue-router'

const { isDark, toggleDark } = useTheme()
</script>

<template>
  <div
    :class="[
      'mx-auto p-4',
      'h-full max-w-screen-lg',
      'flex flex-col gap-2',
    ]"
  >
    <header
      :class="[
        'flex flex-row items-center justify-between',
      ]"
    >
      <h1 class="text-2xl">
        Component Calling
      </h1>
      <div
        :class="[
          'flex flex-row items-center gap-2',
        ]"
      >
        <button class="text-lg" @click="() => toggleDark()">
          <div v-if="isDark" class="i-solar:moon-stars-bold-duotone" />
          <div v-else class="i-solar:sun-bold" />
        </button>
        <a href="https://github.com/moeru-ai/airi/tree/main/apps/component-calling">
          <div class="i-simple-icons:github" />
        </a>
      </div>
    </header>
    <nav
      :class="[
        'w-fit',
        'flex items-center',
        'of-hidden',
        'rounded-lg',
        'bg-neutral-100',
        'dark:bg-neutral-800',
      ]"
    >
      <RouterLink
        to="/"
        :class="[
          'px-3 py-2',
          'transition-all duration-250 ease-in-out',
          'hover:bg-neutral-200',
          'dark:hover:bg-neutral-700',
        ]"
      >
        <h1>Chat</h1>
      </RouterLink>
    </nav>
    <RouterView />
  </div>
</template>

<style>
html,
body,
#app {
  height: 100%;
  margin: 0;
  padding: 0;
  overscroll-behavior: none;
}

html {
  background: #fff;
  transition: all 0.3s ease-in-out;
}

html.dark {
  background: #121212;
  color-scheme: dark;
}
</style>
