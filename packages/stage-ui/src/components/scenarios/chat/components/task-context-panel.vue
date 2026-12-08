<script setup lang="ts">
import { errorMessageFrom } from '@moeru/std'
import { ref } from 'vue'

import { useChatStore } from '../../../../stores/chat'
import { useChatSessionStore } from '../../../../stores/chat/session-store'

const chat = useChatStore()
const session = useChatSessionStore()
const name = ref('')
const busy = ref(false)
const error = ref('')
const confirmingOff = ref(false)

async function action(run: (sessionId: string) => Promise<unknown>) {
  busy.value = true
  error.value = ''
  try {
    await run(session.activeSessionId)
  }
  catch (cause) {
    error.value = errorMessageFrom(cause) ?? 'Task working sets could not be updated.'
  }
  finally {
    busy.value = false
  }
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
      Task working sets · Experimental<span v-if="chat.taskContexts.enabled"> · On</span>
    </summary>
    <p class="my-2 text-neutral-500 dark:text-neutral-400">
      New turns go to the task you choose. The original chat stays visible; older messages are not assigned to a task.
    </p>

    <button v-if="!chat.taskContexts.enabled" type="button" class="underline" :disabled="busy" data-testid="task-context-enable" @click="action(id => chat.enableTaskContexts(id))">
      Enable in this chat
    </button>
    <template v-else>
      <div class="flex flex-wrap items-center gap-2">
        <label for="task-context-select">Active task</label>
        <select
          id="task-context-select"
          class="max-w-full border border-neutral-300 rounded bg-transparent p-1 dark:border-neutral-600"
          data-testid="task-context-select"
          :value="chat.taskContexts.selectedId ?? ''"
          :disabled="busy"
          @change="action(id => chat.selectTaskContext(($event.target as HTMLSelectElement).value, id))"
        >
          <option value="" disabled>
            Select a task
          </option>
          <option v-for="task in chat.taskContexts.tasks" :key="task.id" :value="task.id" :disabled="task.incomplete">
            {{ task.label }}{{ task.incomplete ? ' (unsettled)' : '' }}
          </option>
        </select>

        <form class="flex items-center gap-1" @submit.prevent="add">
          <input v-model="name" aria-label="New task name" maxlength="80" placeholder="New task name" class="min-w-0 border border-neutral-300 rounded bg-transparent p-1 dark:border-neutral-600" data-testid="task-context-name">
          <button type="submit" class="whitespace-nowrap underline" :disabled="busy || !name.trim()" data-testid="task-context-create">
            Create task
          </button>
        </form>
      </div>
      <button v-if="!confirmingOff" type="button" class="mt-2 underline" :disabled="busy" @click="confirmingOff = true">
        Turn off…
      </button>
      <div v-else class="mt-2 flex flex-wrap gap-2">
        <span>Ordinary chat can use the full conversation again.</span>
        <button type="button" class="underline" :disabled="busy" data-testid="task-context-disable" @click="action(async (id) => { await chat.disableTaskContexts(id); confirmingOff = false })">
          Turn off
        </button>
        <button type="button" class="underline" @click="confirmingOff = false">
          Cancel
        </button>
      </div>
    </template>
    <p v-if="error || chat.taskContexts.error" role="alert" class="mt-2 text-red-600 dark:text-red-400">
      {{ error || chat.taskContexts.error }}
    </p>
  </details>
</template>
