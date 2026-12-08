<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { ref, watch } from 'vue'
import { useI18n } from 'vue-i18n'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'

const { t } = useI18n()
const chat = useChatStore()
const session = useChatSessionStore()
const name = ref('')
const busy = ref(false)
const error = ref('')
const confirmingOff = ref(false)
const evidenceKey = ref('')
const evidenceSource = ref('')

watch(() => chat.taskContexts.selectedId, () => {
  evidenceKey.value = ''
  evidenceSource.value = ''
})

function pinEvidence() {
  const key = evidenceKey.value.trim()
  const source = evidenceSource.value
  if (!key || !source)
    return
  return action(async (id) => {
    await chat.pinTaskEvidence(key, source, id)
    evidenceKey.value = ''
    evidenceSource.value = ''
  })
}

async function action(run: (sessionId: string) => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await run(session.activeSessionId)
  }
  catch (cause) {
    error.value = errorMessageFrom(cause) ?? t('stage.chat.task-contexts.update-failed')
  }
  finally {
    busy.value = false
  }
}

async function choose(event: Event) {
  const select = event.currentTarget as HTMLSelectElement
  const taskId = select.value
  await action(id => chat.selectTaskContext(taskId, id))
  select.value = chat.taskContexts.selectedId ?? ''
}

function add() {
  const title = name.value.trim()
  if (!title)
    return
  return action(async (id) => {
    await chat.createTaskContext(title, id)
    name.value = ''
  })
}
</script>

<template>
  <details
    v-if="chat.taskContexts.available"
    class="mb-2 border border-neutral-200 rounded-xl px-3 py-1.5 text-xs dark:border-neutral-700"
    data-testid="task-context-panel"
    :open="chat.taskContexts.enabled || undefined"
  >
    <summary class="cursor-pointer font-medium">
      {{ t('stage.chat.task-contexts.title') }}<span v-if="chat.taskContexts.enabled">{{ t('stage.chat.task-contexts.on') }}</span>
    </summary>
    <p class="my-2 text-neutral-500 dark:text-neutral-400">
      {{ t('stage.chat.task-contexts.description') }} {{ t('stage.chat.task-contexts.limits') }}
    </p>

    <button v-if="!chat.taskContexts.enabled" type="button" class="underline" :disabled="busy" data-testid="task-context-enable" @click="action(id => chat.enableTaskContexts(id))">
      {{ t('stage.chat.task-contexts.enable') }}
    </button>
    <template v-else>
      <div class="flex flex-wrap items-center gap-2">
        <label for="task-context-select">{{ t('stage.chat.task-contexts.active') }}</label>
        <select
          id="task-context-select"
          class="max-w-full border border-neutral-300 rounded bg-transparent p-1 dark:border-neutral-600"
          data-testid="task-context-select"
          :value="chat.taskContexts.selectedId ?? ''"
          :disabled="busy"
          @change="choose"
        >
          <option value="" disabled>
            {{ t('stage.chat.task-contexts.choose') }}
          </option>
          <option v-for="task in chat.taskContexts.tasks" :key="task.id" :value="task.id" :disabled="task.incomplete">
            {{ task.incomplete ? t('stage.chat.task-contexts.unsettled', { title: task.label }) : task.label }}
          </option>
        </select>

        <form class="flex items-center gap-1" @submit.prevent="add">
          <input v-model="name" :aria-label="t('stage.chat.task-contexts.name')" maxlength="80" :placeholder="t('stage.chat.task-contexts.name')" class="min-w-0 border border-neutral-300 rounded bg-transparent p-1 dark:border-neutral-600" data-testid="task-context-name">
          <button type="submit" class="whitespace-nowrap underline" :disabled="busy || !name.trim()" data-testid="task-context-create">
            {{ t('stage.chat.task-contexts.create') }}
          </button>
        </form>
      </div>
      <details v-if="chat.taskContexts.selectedId" class="mt-2" data-testid="task-exact-references">
        <summary class="cursor-pointer">
          {{ t('stage.chat.task-contexts.exact-title') }}
        </summary>
        <p class="my-1 text-neutral-500 dark:text-neutral-400">
          {{ t('stage.chat.task-contexts.exact-help') }}
        </p>
        <form class="flex flex-wrap items-center gap-1" @submit.prevent="pinEvidence">
          <input
            v-model="evidenceKey"
            class="max-w-48 border border-neutral-300 rounded bg-transparent p-1 dark:border-neutral-600"
            :aria-label="t('stage.chat.task-contexts.exact-key')"
            :placeholder="t('stage.chat.task-contexts.exact-key')"
            maxlength="48"
            data-testid="task-evidence-key"
          >
          <select
            v-model="evidenceSource"
            class="max-w-56 border border-neutral-300 rounded bg-transparent p-1 dark:border-neutral-600"
            :aria-label="t('stage.chat.task-contexts.exact-source')"
            data-testid="task-evidence-source"
          >
            <option value="" disabled>
              {{ t('stage.chat.task-contexts.exact-source') }}
            </option>
            <option v-for="source in chat.taskContexts.exactEvidence.candidates" :key="source.id" :value="source.id">
              {{ source.preview }}
            </option>
          </select>
          <button type="submit" class="underline" data-testid="task-evidence-pin" :disabled="busy || !evidenceKey.trim() || !evidenceSource">
            {{ t('stage.chat.task-contexts.exact-pin') }}
          </button>
        </form>
        <ul class="mt-1">
          <li v-for="record in chat.taskContexts.exactEvidence.references" :key="record.key" class="flex items-center gap-2">
            <span>{{ record.key }}</span>
            <button
              v-if="record.active"
              type="button"
              class="underline"
              data-testid="task-evidence-revoke"
              :disabled="busy"
              @click="action(id => chat.revokeTaskEvidence(record.key, id))"
            >
              {{ t('stage.chat.task-contexts.exact-revoke') }}
            </button>
            <span v-else>{{ t('stage.chat.task-contexts.exact-revoked') }}</span>
          </li>
        </ul>
      </details>
      <button v-if="!confirmingOff" type="button" class="mt-2 underline" :disabled="busy" @click="confirmingOff = true">
        {{ t('stage.chat.task-contexts.turn-off-prompt') }}
      </button>
      <div v-else class="mt-2 flex flex-wrap gap-2">
        <span>{{ t('stage.chat.task-contexts.turn-off-warning') }}</span>
        <button type="button" class="underline" :disabled="busy" data-testid="task-context-disable" @click="action(async (id) => { await chat.disableTaskContexts(id); confirmingOff = false })">
          {{ t('stage.chat.task-contexts.turn-off') }}
        </button>
        <button type="button" class="underline" @click="confirmingOff = false">
          {{ t('stage.chat.task-contexts.cancel') }}
        </button>
      </div>
    </template>
    <p v-if="error || chat.taskContexts.error" role="alert" class="mt-2 text-red-600 dark:text-red-400">
      {{ error || t('stage.chat.task-contexts.unreadable') }}
    </p>
  </details>
</template>
