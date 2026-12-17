import { env } from 'node:process'

import { playwright } from '@vitest/browser-playwright'
import { defineConfig } from 'vitest/config'

export default defineConfig({
  test: {
    projects: [
      {
        test: {
          name: 'node',
          include: ['src/**/*.test.ts'],
          exclude: ['src/**/*.browser.test.ts'],
        },
      },
      {
        optimizeDeps: { include: ['valibot'] },
        test: {
          name: 'browser',
          include: ['src/**/*.browser.test.ts'],
          browser: {
            enabled: true,
            headless: true,
            provider: playwright({
              launchOptions: { executablePath: env.AIRI_TEST_CHROMIUM_PATH || undefined },
            }),
            instances: [{ browser: 'chromium' }],
          },
        },
      },
    ],
  },
})
