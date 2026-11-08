import { cwd } from 'node:process'

import vue from '@vitejs/plugin-vue'
import UnoCss from 'unocss/vite'
import Info from 'unplugin-info/vite'
import Yaml from 'unplugin-yaml/vite'
import VueRouter from 'vue-router/vite'

import { DownloadLive2DSDK } from '@proj-airi/unplugin-live2d-sdk'
import { playwright } from '@vitest/browser-playwright'
import { loadEnv, normalizePath } from 'vite'
import { defineConfig } from 'vitest/config'

import unoConfig from './uno.config'

export default defineConfig({
  root: import.meta.dirname,
  plugins: [
    Info(),
    vue(),
    Yaml(),
    UnoCss({
      ...unoConfig,
      // NOTICE:
      // Disable config discovery to preserve the initial stylesheet scan below.
      // The discovered config replaces inline content through a shallow merge.
      // Source: loadConfig in node_modules/@unocss/config/dist/index.mjs uses
      // Object.assign(defaults, inlineConfig, result.config ?? {}).
      // When discovery preserves inline content.filesystem, remove configFile: false
      // and the explicit unoConfig import and spreads. Verify the shuffled browser suite.
      configFile: false,
      // Generate the initial stylesheet before parallel browser files mount.
      // Late utility extraction can resize controls during layout assertions.
      content: {
        ...unoConfig.content,
        filesystem: [
          `${normalizePath(import.meta.dirname)}/src/**/*.vue`,
          `${normalizePath(import.meta.dirname)}/../../packages/stage-layouts/src/**/*.vue`,
          `${normalizePath(import.meta.dirname)}/../../packages/stage-ui/src/**/*.vue`,
          `${normalizePath(import.meta.dirname)}/../../packages/ui/src/**/*.vue`,
        ],
      },
    }),
  ],
  test: {
    env: loadEnv('test', cwd(), ''),
    projects: [
      {
        extends: true,
        test: {
          name: 'node',
          include: ['src/**/*.test.ts', 'scripts/**/*.test.ts'],
          exclude: ['src/**/*.browser.test.ts', '**/node_modules/**', '**/.git/**'],
          setupFiles: ['../../packages/stage-ui/src/test/setup-client-storage.ts'],
          fileParallelism: false,
          maxWorkers: 1,
        },
      },
      {
        extends: true,
        plugins: [
          DownloadLive2DSDK(),
          // The settings pages carry a `<route>` block, and this plugin is the
          // one that turns that block into a module. A test that imports a page
          // fails to resolve it without this plugin.
          VueRouter({ dts: false, routesFolder: ['src/renderer/pages'] }),
        ],
        test: {
          name: 'browser',
          include: ['src/**/*.browser.test.ts'],
          exclude: ['**/node_modules/**', '**/.git/**'],
          setupFiles: [
            '../../packages/stage-ui/src/test/setup-client-storage.ts',
            './src/test/setup-live2d.browser.ts',
          ],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright(),
            instances: [
              { browser: 'chromium' },
            ],
          },
        },
      },
    ],
  },
})
