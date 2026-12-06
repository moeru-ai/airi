<script setup lang="ts">
import { Button, Modal } from '@proj-airi/ui'
import { shallowRef } from 'vue'

const reading = shallowRef(false)
const confirm = shallowRef(false)
</script>

<template>
  <Story title="Modal" group="misc" :layout="{ type: 'grid', width: '100%' }">
    <Variant id="reading" title="Reading view">
      <div :class="['p-4']">
        <Button label="Open" color="primary" @click="reading = true" />
        <Modal
          v-model:open="reading"
          title="Announcements"
          close-label="Close"
          icon="i-solar:document-text-outline"
          accent
          content-class="min-h-[min(340px,calc(100dvh-4rem))] w-[min(580px,calc(100vw-3rem))]"
        >
          <div :class="['px-7 py-6 text-sm leading-7 text-neutral-700 dark:text-neutral-300']">
            Characters now keep their chats and memories together. The desktop app opens announcements in a window of
            its own.
          </div>
        </Modal>
      </div>
    </Variant>

    <Variant id="footer" title="With description and footer">
      <div :class="['p-4']">
        <Button label="Open" color="primary" @click="confirm = true" />
        <Modal
          v-model:open="confirm"
          title="Leave this chat?"
          description="The draft in the composer stays on this device."
          close-label="Close"
        >
          <div :class="['px-6 pb-2 text-sm text-neutral-600 dark:text-neutral-300']">
            You can come back to it from the chat list.
          </div>
          <template #footer>
            <Button label="Stay" @click="confirm = false" />
            <Button label="Leave" color="primary" variant="primary" @click="confirm = false" />
          </template>
        </Modal>
      </div>
    </Variant>
  </Story>
</template>
