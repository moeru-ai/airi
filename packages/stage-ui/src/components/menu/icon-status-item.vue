<script setup lang="ts">
import type { ProviderDeployment, ProviderPricing } from '../../libs/providers/attributes'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

const props = defineProps<{
  title: string
  description?: string
  icon?: string
  iconColor?: string
  iconImage?: string
  to: string
  configured?: boolean
  syncState?: 'synced' | 'pending' | 'not-uploaded'
  pricing?: ProviderPricing
  deployment?: ProviderDeployment
  beginnerRecommended?: boolean
}>()

const { t } = useI18n()

const syncIcons = {
  'synced': {
    className: 'i-solar:cloud-check-outline',
    label: () => t('settings.pages.providers.sync.synced'),
  },
  'pending': {
    className: 'i-solar:cloud-upload-outline',
    label: () => t('settings.pages.providers.sync.pending'),
  },
  'not-uploaded': {
    className: 'i-solar:cloud-cross-outline',
    label: () => t('settings.pages.providers.sync.not-uploaded'),
  },
} as const

const syncIcon = computed(() => props.syncState ? syncIcons[props.syncState] : undefined)
</script>

<template>
  <div
    :class="[
      'menu-icon-status-item',
      'h-full w-full',
      'flex flex-col',
      'cursor-pointer',
      'of-hidden',
      'border-2 border-neutral-100 rounded-xl border-solid',
      'bg-neutral-50 drop-shadow-none',
      'transition-all duration-400 ease-in-out',
      'dark:border-neutral-800/25 dark:bg-neutral-800',
      'hover:border-primary-500/30 hover:drop-shadow-[0px_4px_4px_rgba(220,220,220,0.4)]',
      'active:drop-shadow-[0px_0px_0px_rgba(220,220,220,0.25)]',
      'dark:hover:border-primary-400/30 dark:hover:drop-shadow-none',
    ]"
  >
    <RouterLink
      :class="[
        'menu-icon-status-item-link',
        'relative',
        'w-full',
        'flex flex-1 flex-row items-start',
        'overflow-hidden',
        'rounded-lg',
        'bg-white',
        'p-5',
        'text-left',
        'transition-all duration-400 ease-in-out',
        'dark:bg-neutral-900',
      ]"
      :to=" props.to"
    >
      <div class="z-1 flex-1">
        <div
          :class="[
            'menu-icon-status-item-title',
            'text-lg font-normal',
            'transition-all duration-400 ease-in-out',
          ]"
        >
          {{ props.title }}
        </div>
        <div
          :class="[
            'menu-icon-status-item-description',
            'text-sm text-neutral-500',
            'transition-all duration-400 ease-in-out',
            'dark:text-neutral-400',
          ]"
        >
          <span>{{ props.description || '' }}</span>
        </div>

        <div
          v-if="props.pricing || props.deployment || props.beginnerRecommended"
          :class="[
            'mt-2',
            'flex flex-wrap gap-1.5',
          ]"
        >
          <div
            v-if="props.beginnerRecommended"
            :class="[
              'rounded-md',
              'bg-green-500',
              'px-1.5 py-0.5',
              'text-[10px] text-white font-bold tracking-wider uppercase',
            ]"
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
            {{ props.pricing === 'free' ? t('settings.pages.providers.filters.free') : t('settings.pages.providers.filters.paid') }}
          </div>
          <div
            v-if="props.deployment"
            :class="[
              'rounded-md px-1.5 py-0.5 text-[10px] font-bold tracking-wider uppercase',
              'bg-neutral-500/10 text-neutral-600 dark:bg-neutral-400/15 dark:text-neutral-300',
            ]"
          >
            {{ props.deployment === 'local' ? t('settings.pages.providers.filters.local') : t('settings.pages.providers.filters.cloud') }}
          </div>
        </div>
      </div>
      <template v-if="props.icon">
        <div
          :class="[
            'menu-icon-status-item-icon grayscale-100',
            'absolute right-0',
            'size-16',
            'translate-y-2 transition-all duration-400 ease-in-out',
            'text-neutral-400/50',
            'dark:text-neutral-600/50',
            props.icon,
          ]"
        />
      </template>
      <template v-if="props.iconColor">
        <div
          :class="[
            'menu-icon-status-item-icon-color grayscale-100',
            'absolute right-0',
            'size-16',
            'translate-y-2 transition-all duration-400 ease-in-out',
            'text-neutral-400/50',
            'dark:text-neutral-600/50',
            props.iconColor,
          ]"
        />
      </template>
      <template v-if="props.iconImage">
        <img
          :src="props.iconImage"
          :class="[
            'menu-icon-status-item-icon-image grayscale-100',
            'absolute right-0',
            'size-16',
            'translate-y-2 transition-all duration-400 ease-in-out',
          ]"
        >
      </template>
    </RouterLink>
    <span
      v-if="syncIcon"
      role="img"
      :aria-label="syncIcon.label()"
      :title="syncIcon.label()"
      :class="[
        syncIcon.className,
        'absolute right-3 top-3 z-2 size-4',
        'text-neutral-400 dark:text-neutral-500',
      ]"
    />
    <div class="p-2">
      <div
        v-if="props.configured"
        :class="[
          'size-4',
          'rounded-full',
          'bg-green-500 shadow-lg',
        ]"
      />
      <div
        v-else
        :class="[
          'size-4',
          'border-2 border-neutral-200 rounded-full',
          'bg-white',
          'dark:border-neutral-700 dark:bg-neutral-900',
        ]"
      />
    </div>
  </div>
</template>

<style scoped>
.menu-icon-status-item {
  position: relative;
  overflow: hidden;
}

.menu-icon-status-item::before {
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

.menu-icon-status-item:hover::before,
.menu-icon-status-item._hover::before {
  --at-apply: 'bg-gradient-to-r from-primary-500/20 via-primary-500/10 to-transparent dark:from-primary-400/20 dark:via-primary-400/10 dark:to-transparent';
  width: 50%;
  opacity: 1;
}

.menu-icon-status-item-link::after {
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

.menu-icon-status-item-icon-color {
  opacity: 0.5;
}

.menu-icon-status-item:hover .menu-icon-status-item-title,
.menu-icon-status-item._hover .menu-icon-status-item-title {
  --at-apply: text-primary-600;
}

.menu-icon-status-item:hover .menu-icon-status-item-description,
.menu-icon-status-item._hover .menu-icon-status-item-description {
  --at-apply: text-primary-600;
  opacity: 0.8;
}

.menu-icon-status-item:hover .menu-icon-status-item-icon,
.menu-icon-status-item._hover .menu-icon-status-item-icon,
.menu-icon-status-item:hover .menu-icon-status-item-icon-color,
.menu-icon-status-item._hover .menu-icon-status-item-icon-color {
  --at-apply: text-primary-500;
  scale: 1.2;
}

.dark .menu-icon-status-item:hover .menu-icon-status-item-title,
.dark .menu-icon-status-item._hover .menu-icon-status-item-title {
  --at-apply: text-primary-300;
}

.dark .menu-icon-status-item:hover .menu-icon-status-item-description,
.dark .menu-icon-status-item._hover .menu-icon-status-item-description {
  --at-apply: text-primary-300;
  opacity: 0.8;
}

.dark .menu-icon-status-item:hover .menu-icon-status-item-icon,
.dark .menu-icon-status-item._hover .menu-icon-status-item-icon,
.dark .menu-icon-status-item:hover .menu-icon-status-item-icon-color,
.dark .menu-icon-status-item._hover .menu-icon-status-item-icon-color {
  --at-apply: text-primary-400;
}
</style>
