<script setup lang="ts">
</script>

<template>
  <div
    :class="[
      'relative',
      'min-h-[120px]',
      'flex flex-col items-center justify-center',
      'cursor-pointer',
      'border-2 border-neutral-200 rounded-xl border-solid',
      'bg-white/60 opacity-95',
      'p-6',
      'transition-all duration-300',
      'hover-scale-100 hover-opacity-100 hover-shadow-md',
      'dark:border-neutral-700 dark:bg-black/30 dark:hover-shadow-lg',
      'hover:border-primary-300 hover:bg-white/80',
      'dark:hover:border-primary-700 dark:hover:bg-black/40',
    ]"
  >
    <div
      :class="[
        'i-solar:add-square-line-duotone',
        'mb-4',
        'text-5xl text-neutral-400',
        'dark:text-neutral-500',
      ]"
    />
    <p class="text-neutral-600 font-medium dark:text-neutral-300">
      Create New Character
    </p>
  </div>
</template>
