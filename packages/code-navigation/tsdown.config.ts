import { defineConfig } from 'tsdown'

export default defineConfig({
  entry: ['src/bin/run.ts', 'src/session.ts'],
  format: ['esm'],
  target: 'node22',
})
