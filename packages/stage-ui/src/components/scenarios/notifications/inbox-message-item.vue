<script setup lang="ts">
import type { InboxMessageView } from './inbox-presentation'

defineProps<{
  message: InboxMessageView
  age: string
}>()

const emit = defineEmits<{
  open: []
}>()
</script>

<template>
  <li :class="['relative']">
    <!--
      Opening a message marks it read. Only an operator message can carry a link, which sits below this button.
      This stays a plain button: BasicButton centers its content and scales on press,
      which suits a compact action but not a full-width, two-line list row.
    -->
    <button
      type="button"
      :class="[
        'w-full flex flex-col gap-1 rounded-2xl px-4 py-3 text-left',
        'transition-colors duration-200 ease-in-out outline-none',
        'hover:bg-neutral-200/60 dark:hover:bg-neutral-700/50',
        'focus-visible:outline-2 focus-visible:outline-primary-400',
      ]"
      @click="emit('open')"
    >
      <span :class="['flex items-baseline gap-3']">
        <span
          :class="[
            'min-w-0 flex-1 truncate text-sm text-neutral-900 dark:text-neutral-100',
            message.unread ? 'font-semibold' : 'font-normal',
          ]"
        >
          {{ message.title }}
        </span>
        <span :class="['shrink-0 text-xs text-neutral-400 dark:text-neutral-500']">
          {{ age }}
        </span>
      </span>
      <span
        :class="[
          'text-xs leading-relaxed text-neutral-500 dark:text-neutral-400',
          message.fullBody ? 'whitespace-pre-wrap break-words' : 'line-clamp-2',
        ]"
      >
        {{ message.body }}
      </span>
    </button>
    <!-- A link cannot sit inside the row button, so it follows it. Following the link also marks the message read. -->
    <div v-if="message.action" :class="['px-4 pb-3']">
      <a
        :href="message.action.url"
        target="_blank"
        rel="noopener noreferrer"
        data-testid="inbox-message-action"
        :class="[
          'inline-flex items-center gap-1.5 rounded-full px-3 py-1.5 text-xs font-medium transition-colors',
          'bg-primary-500/12 text-primary-700 hover:bg-primary-500/20',
          'dark:bg-primary-400/18 dark:text-primary-200 dark:hover:bg-primary-400/28',
          'focus-visible:outline-2 focus-visible:outline-primary-500',
        ]"
        @click="emit('open')"
      >
        <span>{{ message.action.label }}</span>
        <span aria-hidden="true" :class="['i-solar:arrow-right-up-linear size-3.5']" />
      </a>
    </div>
    <!-- The unread mark of a row. It uses the theme color like Badge, but stays smaller than the trigger dot, so it does not compete with the title. -->
    <span
      v-if="message.unread"
      aria-hidden="true"
      :class="['absolute left-1.5 top-[1.15rem] size-1.5 rounded-full bg-primary-400']"
    />
  </li>
</template>
