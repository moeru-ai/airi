import jsPlugin from '@alint-js/plugin-js'

import { defineConfig } from '@alint-js/cli'

export default defineConfig([
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/build/**',
      '**/out/**',
      '**/.output/**',
      '**/.nitro/**',
      '**/.nuxt/**',
      '**/.astro/**',
      '**/.turbo/**',
      '**/.vitepress/cache/**',
      '**/.vitepress/dist/**',
      '**/coverage/**',
      '.worktrees/**',
      '.agents/**',
      '.github/**',
      '.jj/**',
      '**/assets/js/**',
      '**/assets/live2d/models/**',
      '**/drizzle/**',
      '**/flatpak/**',
      '**/flatpak-repo/**',
      'packages/cloud-client/src/generated/**',
      'apps/stage-tamagotchi/src/bindings/**',
      'apps/stage-tamagotchi-electron/src/renderer/bindings/**',
      'apps/stage-tamagotchi-kirie/addons/**',
      'apps/stage-pocket/ios/**',
      'apps/stage-pocket/android/**',
      '**/*.{test,spec,story}.{js,jsx,ts,tsx,mjs,cjs,mts,cts}',
      '**/stories/**',
    ],
  },
  {
    extends: ['js/recommended'],
    files: ['**/*.{js,jsx,ts,tsx,mjs,cjs,mts,cts}'],
    plugins: {
      js: jsPlugin,
    },
  },
])
