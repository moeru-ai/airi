<script setup lang="ts">
import type { ProviderDeployment, ProviderPricing } from '../../libs/providers/attributes'

import { computed } from 'vue'
import { RouterLink } from 'vue-router'

const props = defineProps<{
  title: string
  description?: string
  icon?: string
  iconColor?: string
  iconImage?: string
  to?: string
  configured?: boolean
  syncState?: 'synced' | 'pending' | 'not-uploaded'
  pricing?: ProviderPricing
  deployment?: ProviderDeployment
  beginnerRecommended?: boolean
}>()

const syncIcons = {
  'synced': {
    className: 'i-solar:cloud-check-outline',
    labelKey: 'settings.pages.providers.sync.synced',
  },
  'pending': {
    className: 'i-solar:cloud-upload-outline',
    labelKey: 'settings.pages.providers.sync.pending',
  },
  'not-uploaded': {
    className: 'i-solar:cloud-cross-outline',
    labelKey: 'settings.pages.providers.sync.not-uploaded',
  },
} as const

const syncIcon = computed(() => props.syncState ? syncIcons[props.syncState] : undefined)
/** True when `iconColor` carries an icon class (for example `i-logos:*`), not a text color utility. */
const hasColorIconClass = computed(() => Boolean(props.iconColor && /(?:^|\s)i-/.test(props.iconColor)))
</script>

<template>
  <div
    flex="~ col"
    bg="neutral-50 dark:neutral-800"
    :class="[
      'menu-icon-status-item',
      'h-full w-full of-hidden rounded-xl border-2 border-solid border-neutral-100 dark:border-neutral-800/25',
      'transition-all duration-400 ease-in-out',
      props.to ? 'menu-icon-status-item-interactive cursor-pointer hover:border-primary-500/30 dark:hover:border-primary-400/30 hover:drop-shadow-[0px_4px_4px_rgba(220,220,220,0.4)] active:drop-shadow-[0px_0px_0px_rgba(220,220,220,0.25)] dark:hover:drop-shadow-none' : '',
    ]"
  >
    <component
      :is="props.to ? RouterLink : 'div'"
      :to="props.to"
      flex="~ row"
      class="menu-icon-status-item-link"
      bg="white dark:neutral-900"
      transition="all ease-in-out duration-400"
      relative w-full flex-1 items-center justify-between gap-4 overflow-hidden rounded-lg p-4 text-left
    >
      <div z-1 min-w-0 flex-1>
        <div
          text-base font-medium
          class="menu-icon-status-item-title"
          transition="all ease-in-out duration-400"
        >
          {{ props.title }}
        </div>
        <div
          text="sm neutral-500 dark:neutral-400"
          class="menu-icon-status-item-description mt-0.5 leading-snug"
          transition="all ease-in-out duration-400"
        >
          <span>{{ props.description || '' }}</span>
        </div>

        <div v-if="props.pricing || props.deployment || props.beginnerRecommended" mt-2 flex flex-wrap gap-1.5>
          <div
            v-if="props.beginnerRecommended"
            text="[10px] white" rounded-md bg-green-500 px-1.5 py-0.5 font-bold tracking-wider uppercase
          >
            {{ $t('settings.pages.providers.labels.recommended') }}
          </div>
          <div
            v-if="props.pricing"
            :class="[
              'rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wider uppercase',
              'bg-neutral-500/10 text-neutral-600 dark:bg-neutral-400/15 dark:text-neutral-300',
            ]"
          >
            {{ $t(`settings.pages.providers.filters.${props.pricing}`) }}
          </div>
          <div
            v-if="props.deployment"
            :class="[
              'rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wider uppercase',
              'bg-neutral-500/10 text-neutral-600 dark:bg-neutral-400/15 dark:text-neutral-300',
            ]"
          >
            {{ $t(`settings.pages.providers.filters.${props.deployment}`) }}
          </div>
        </div>
      </div>
      <template v-if="hasColorIconClass">
        <div
          class="menu-icon-status-item-icon-color z-1 shrink-0"
          transition="all ease-in-out duration-400"
          size-10
          :class="[props.iconColor]"
          aria-hidden="true"
        />
      </template>
      <template v-else-if="props.icon">
        <div
          class="menu-icon-status-item-icon z-1 shrink-0"
          transition="all ease-in-out duration-400"
          size-10
          :class="[
            props.icon,
            props.iconColor
              ? props.iconColor
              : props.configured
                ? 'text-neutral-700 dark:text-neutral-200'
                : 'text-neutral-400/75 dark:text-neutral-500/75',
          ]"
          aria-hidden="true"
        />
      </template>
      <template v-else-if="props.iconImage">
        <img
          :src="props.iconImage"
          :alt="props.title"
          class="menu-icon-status-item-icon-image z-1 size-10 shrink-0 object-contain"
          transition="all ease-in-out duration-400"
        >
      </template>
    </component>
    <span
      v-if="syncIcon"
      role="img"
      :aria-label="$t(syncIcon.labelKey)"
      :title="$t(syncIcon.labelKey)"
      :class="[
        syncIcon.className,
        'absolute right-3 top-3 z-2 size-4',
        'text-neutral-400 dark:text-neutral-500',
      ]"
    />
    <div :class="['flex items-center gap-2 px-4 py-2.5']">
      <div v-if="props.configured" size-3.5 shrink-0 bg="green-500" rounded-full />
      <div v-else size-3.5 shrink-0 border="2 neutral-200 dark:neutral-700" rounded-full bg="white dark:neutral-900" />
      <slot name="tray" />
    </div>
  </div>
</template>

<style scoped>
.menu-icon-status-item {
  position: relative;
  overflow: hidden;
}

.menu-icon-status-item-interactive::before {
  --at-apply: 'bg-gradient-to-r from-primary-500/0 to-primary-500/0 dark:from-primary-400/0 dark:to-primary-400/0';
  content: '';
  position: absolute;
  inset: 0;
  z-index: 0;
  width: 25%;
  height: 100%;
  transition: all 0.4s ease-in-out;
  mask-image: linear-gradient(120deg, white 100%);
  opacity: 0;
}

.menu-icon-status-item-interactive:hover::before,
.menu-icon-status-item-interactive._hover::before {
  --at-apply: 'bg-gradient-to-r from-primary-500/20 via-primary-500/10 to-transparent dark:from-primary-400/20 dark:via-primary-400/10 dark:to-transparent';
  width: 50%;
  opacity: 1;
}

.menu-icon-status-item-interactive .menu-icon-status-item-link::after {
  --at-apply: 'bg-dotted-[neutral-200/80] hover:bg-dotted-[primary-300/50] dark:bg-dotted-[neutral-700/40] dark:hover:bg-dotted-[primary-200/20]';
  position: absolute;
  inset: 0;
  z-index: -2;
  width: 100%;
  height: 100%;
  background-size: 10px 10px;
  content: '';
  mask-image: linear-gradient(165deg, white 30%, transparent 50%);
  transition: all 0.4s ease-in-out;
}

.menu-icon-status-item-interactive:hover .menu-icon-status-item-title,
.menu-icon-status-item-interactive._hover .menu-icon-status-item-title {
  --at-apply: text-primary-600;
}

.menu-icon-status-item-interactive:hover .menu-icon-status-item-description,
.menu-icon-status-item-interactive._hover .menu-icon-status-item-description {
  --at-apply: text-primary-600;
  opacity: 0.8;
}

.menu-icon-status-item-interactive:hover .menu-icon-status-item-icon,
.menu-icon-status-item-interactive._hover .menu-icon-status-item-icon {
  --at-apply: text-primary-500;
  scale: 1.08;
}

.menu-icon-status-item-interactive:hover .menu-icon-status-item-icon-color,
.menu-icon-status-item-interactive._hover .menu-icon-status-item-icon-color {
  scale: 1.08;
}

.dark .menu-icon-status-item-interactive:hover .menu-icon-status-item-title,
.dark .menu-icon-status-item-interactive._hover .menu-icon-status-item-title {
  --at-apply: text-primary-300;
}

.dark .menu-icon-status-item-interactive:hover .menu-icon-status-item-description,
.dark .menu-icon-status-item-interactive._hover .menu-icon-status-item-description {
  --at-apply: text-primary-300;
  opacity: 0.8;
}

.dark .menu-icon-status-item-interactive:hover .menu-icon-status-item-icon,
.dark .menu-icon-status-item-interactive._hover .menu-icon-status-item-icon {
  --at-apply: text-primary-400;
}
</style>
