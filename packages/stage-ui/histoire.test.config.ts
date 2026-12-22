import { defineConfig } from 'histoire'

import config from './histoire.config'

export default defineConfig({
  ...config,
  storyMatch: [
    'src/components/scenarios/status/model-asset-progress.story.vue',
  ],
})
