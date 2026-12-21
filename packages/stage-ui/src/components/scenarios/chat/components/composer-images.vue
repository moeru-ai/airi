<script setup lang="ts">
import { useI18n } from 'vue-i18n'

import ChatComposerItemRow from './composer-item-row.vue'
import ChatImageAttachmentPreview from './image-attachment-preview.vue'

/**
 * The images of a composer, in the order of the picks. An image that is being read holds its place, and the picture
 * takes that place when it is attached.
 */
defineOptions({ inheritAttrs: false })

const props = defineProps<{
  /** An image has no file while it is being read. */
  images: readonly { id: string, file?: File }[]
}>()

const emit = defineEmits<{
  remove: [id: string]
}>()

const { t } = useI18n()
</script>

<template>
  <ChatComposerItemRow v-slot="{ item: image }" :items="props.images" :item-key="image => image.id" :class="['p-2', $attrs.class]">
    <ChatImageAttachmentPreview :file="image.file" @remove="emit('remove', image.id)" />
  </ChatComposerItemRow>
  <p v-if="props.images.some(image => !image.file)" role="status" :class="['sr-only']">
    {{ t('stage.chat.images.reading') }}
  </p>
</template>
