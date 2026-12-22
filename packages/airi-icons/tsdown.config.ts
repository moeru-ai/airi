import process from 'node:process'

import { mkdir, rename, writeFile } from 'node:fs/promises'
import { resolve } from 'node:path'

import { importDirectory } from '@iconify/tools'
import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['./src/index.js'],
  // Keep existing icons.json in place during rebuilds so concurrent UnoCSS loaders never see index.mjs without it.
  clean: false,
  deps: {
    neverBundle: ['./icons.json'],
  },
  hooks: {
    // Emit icons.json atomically before index.mjs so concurrent postinstall tasks never import a missing JSON file.
    'build:before': async ({ options }) => {
      const iconSet = await importDirectory(resolve(options.cwd, 'assets'), {
        prefix: 'airi-icons',
      })

      await mkdir(options.outDir, { recursive: true })
      const target = resolve(options.outDir, 'icons.json')
      const tempTarget = resolve(options.outDir, `icons.json.${process.pid}.tmp`)
      await writeFile(tempTarget, `${JSON.stringify(iconSet.export(), null, 2)}\n`)
      await rename(tempTarget, target)
    },
  },
})
