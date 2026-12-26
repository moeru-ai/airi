import type { Scanner } from '@x18n/cli'

import { describe, expect, it } from 'vitest'

import { translationKeys } from './x18n-translation-keys'

const { scanners } = translationKeys({ namespaces: ['settings', 'stage'] })

/** The keys that the plugin finds in a file. A key that only the runtime completes ends with `*`. */
async function keysOf(text: string, extension = 'vue') {
  const [scanner] = scanners as readonly Scanner[]
  // The scanner reads only the file. The context belongs to the scanners that read call specs.
  const { usages } = await scanner.scan({ path: `file.${extension}`, text, extension }, {} as Parameters<Scanner['scan']>[1])
  return usages.map(usage => `${usage.keyPrefix ? `${usage.keyPrefix}.` : ''}${usage.raw}${usage.dynamic === 'prefix' ? '*' : ''}`)
}

describe('translationKeys', () => {
  it.each([
    ['an arrow function', 'const tn = (key: string) => t(`settings.mcp.${key}`)'],
    ['an arrow function with params', 'const tn = (key: string, params?: object) => t(`settings.mcp.${key}`, params ?? {})'],
    ['an arrow function with a block', 'const tn = (key: string) => { return t(`settings.mcp.${key}`) }'],
    ['a function declaration', 'function tn(key: string) { return t(`settings.mcp.${key}`) }'],
  ])('completes the keys of a helper that is %s', async (_, helper) => {
    const keys = await keysOf(`
<script setup lang="ts">
${helper}
const title = tn('script')
</script>

<template>
  <h3 :title="tn('attribute')" @click="open(); tn('handler')">
    {{ tn('interpolation') }}
    <p v-for="item in items" :key="item">{{ item ? tn('yes') : tn(item ? 'no' : 'other') }}</p>
  </h3>
</template>
`)

    expect(keys.sort()).toEqual(['attribute', 'handler', 'interpolation', 'no', 'other', 'script', 'yes'].map(key => `settings.mcp.${key}`))
  })

  it('completes the keys of a helper whose prefix is a constant', async () => {
    const keys = await keysOf('const PREFIX = \'settings.mcp\'\nconst tn = (key: string) => t(`${PREFIX}.${key}`)\ntn(\'title\')', 'ts')

    // The helper itself can reach each key under its prefix, so none of them counts as unused.
    expect(keys).toEqual(['settings.mcp.*', 'settings.mcp.title'])
  })

  it('resolves the constants of a key', async () => {
    expect(await keysOf(`
<script setup lang="ts">
const KEY = 'settings.pages.account'
const title = t(\`\${KEY}.script\`)
</script>

<template>
  <p :title="t(KEY)">{{ t(\`\${KEY}.template\`) }} {{ t(\`\${KEY}.\${state}\`) }}</p>
</template>
`)).toEqual(['settings.pages.account.script', 'settings.pages.account', 'settings.pages.account.template', 'settings.pages.account.*'])
  })

  it('reads the keys that code gives to a component, a table, or a route', async () => {
    expect(await keysOf(`
<script setup lang="ts">
const models = [{ id: 'settings.gradle.kts', labelKey: 'stage.model.label', storageKey: 'app/model' }]
</script>

<template>
  <Row title-key="settings.row.title" title="settings.row.text" />
</template>

<route lang="yaml">
meta:
  layout: settings
  titleKey: settings.pages.models.title
</route>
`)).toEqual(['stage.model.label', 'settings.row.title', 'settings.pages.models.title'])
  })
})
