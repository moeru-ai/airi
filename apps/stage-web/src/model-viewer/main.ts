import Tres from '@tresjs/core'

import { bootstrapClientStorage } from '@proj-airi/stage-shared/storage'
import { createPinia } from 'pinia'
import { createApp } from 'vue'

import ModelViewer from './model-viewer.vue'

import '@unocss/reset/tailwind.css'
import 'uno.css'

/**
 * Entry of the embeddable model viewer.
 *
 * It mounts only the stage renderers, not the whole app: no router, sign-in, onboarding, or analytics.
 * The model settings of the renderers still live in client storage, so that storage must start first.
 */
async function bootstrap() {
  await bootstrapClientStorage()
  createApp(ModelViewer)
    .use(createPinia())
    .use(Tres)
    .mount('#app')
}

void bootstrap()
