import { defineConfig } from 'histoire'

import config from './histoire.config'

export default defineConfig({
  ...config,
  storyMatch: [
    'src/components/form/checkbox/checkbox.story.vue',
  ],
})
