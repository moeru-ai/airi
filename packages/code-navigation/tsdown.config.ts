import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/bin/run.ts', 'src/session.ts'],
  format: ['esm'],
  deps: { alwaysBundle: ['@proj-airi/saved-source-navigation'] },
  target: 'node22',
})
