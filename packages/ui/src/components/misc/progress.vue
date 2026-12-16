<script setup lang="ts">
const props = withDefaults(defineProps<{
  progress?: number
  indeterminate?: boolean
  barClass?: string
  trackClass?: string
  sizeClass?: string
}>(), {
  progress: 0,
  indeterminate: false,
  barClass: undefined,
  trackClass: undefined,
  sizeClass: 'h-4',
})
</script>

<template>
  <div
    role="progressbar"
    :aria-valuenow="props.indeterminate ? undefined : props.progress"
    :aria-valuemin="0"
    :aria-valuemax="100"
    :class="['relative overflow-hidden rounded-full', props.sizeClass]"
  >
    <div
      v-if="props.indeterminate"
      :class="[
        props.barClass ? props.barClass : 'bg-primary-300 dark:bg-primary-300/50',
        'progress-indeterminate-bar absolute inset-y-0 left-0 w-2/5 rounded-full',
      ]"
    />
    <div
      v-else
      :class="[
        props.barClass ? props.barClass : 'bg-primary-300 dark:bg-primary-300/50',
        props.progress > 0 ? 'min-w-2' : '',
        'absolute inset-y-0 left-0 rounded-full will-change-[width]',
        'transition-[width] duration-500 ease-in-out',
      ]"
      :style="{ width: `${props.progress}%` }"
    >
      <div
        v-if="props.progress < 100"
        :class="['progress-shine-animation absolute inset-0 origin-left rounded-full bg-white']"
      />
    </div>
    <div
      :class="[
        props.trackClass ? props.trackClass : 'bg-neutral-100 dark:bg-neutral-900',
        'w-full rounded-full',
        props.sizeClass,
      ]"
    />
  </div>
</template>

<style scoped>
.progress-shine-animation {
  animation: progress-shine 2s cubic-bezier(0.35, 0.08, 0.04, 0.99) infinite;
  will-change: transform, opacity;
}

.progress-indeterminate-bar {
  animation: progress-indeterminate 1.4s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  will-change: transform;
}

@media (prefers-reduced-motion: reduce) {
  .progress-shine-animation {
    animation: none;
    opacity: 0;
  }

  .progress-indeterminate-bar {
    width: 100%;
    opacity: 0.45;
    animation: none;
  }
}

@keyframes progress-shine {
  0% {
    opacity: 0.4;
    transform: scale(0, 1);
  }
  100% {
    opacity: 0;
    transform: scale(1, 1);
  }
}

@keyframes progress-indeterminate {
  0% {
    transform: translateX(-100%);
  }
  100% {
    transform: translateX(350%);
  }
}
</style>
