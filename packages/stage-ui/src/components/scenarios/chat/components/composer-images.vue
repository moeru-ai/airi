<script setup lang="ts">
import type { ChatImageAttachment } from '../composables/use-chat-images'

import { computed } from 'vue'
import { useI18n } from 'vue-i18n'

import ChatComposerItemRow from './composer-item-row.vue'
import ChatImageAttachmentPreview from './image-attachment-preview.vue'

/**
 * The images of a composer: the attached ones, then the ones that are being read. An image that is being read holds its
 * place, and the picture takes that place when it is attached.
 */
defineOptions({ inheritAttrs: false })

const props = defineProps<{
  attachments: readonly ChatImageAttachment[]
  /** The preview ids of the images that are being read. */
  reading: readonly string[]
}>()

const emit = defineEmits<{
  remove: [index: number]
}>()

const { t } = useI18n()

const images = computed(() => [
  ...props.attachments.map(attachment => ({ id: attachment.previewId, file: attachment.file })),
  ...props.reading.map(id => ({ id, file: undefined })),
])
</script>

<template>
  <ChatComposerItemRow v-slot="{ item: image, index }" :items="images" :item-key="image => image.id" :class="['p-2', $attrs.class]">
    <ChatImageAttachmentPreview :file="image.file" @remove="emit('remove', index)" />
  </ChatComposerItemRow>
  <p v-if="props.reading.length" role="status" :class="['sr-only']">
    {{ t('stage.chat.images.reading') }}
  </p>
</template>
