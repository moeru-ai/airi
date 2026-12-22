import { defineConfig } from 'tsdown'

export default defineConfig([
  {
    entry: ['src/contracts.ts', 'src/client.ts', 'src/native.ts', 'src/server.ts'],
    dts: true,
  },
  {
    entry: { service: 'src/bin/run.ts' },
    outDir: 'bundle/server',
    platform: 'node',
    target: 'node22',
    shims: true,
    deps: { alwaysBundle: [/.*/], neverBundle: ['bufferutil', 'utf-8-validate'] },
  },
  {
    entry: { client: 'src/client.ts' },
    outDir: 'bundle/client',
    platform: 'browser',
    target: 'es2022',
    deps: { alwaysBundle: [/.*/] },
  },
])
