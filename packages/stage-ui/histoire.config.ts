import Info from 'unplugin-info/vite'

import { HstVue } from '@histoire/plugin-vue'
import { defineConfig } from 'histoire'

export default defineConfig({
  test: {
    storyCollectTimeout: 120_000,
    collectTimeout: 600_000,
    maxWorkers: 3,
  },
  routerMode: 'hash',
  ui: {
    framePadding: 16,
  },
  backgroundPresets: [
    {
      label: 'Transparent',
      color: 'transparent',
      contrastColor: '#333',
    },
    {
      label: 'White',
      color: '#fff',
      contrastColor: '#333',
    },
    {
      label: 'Light gray',
      color: '#aaa',
      contrastColor: '#eee',
    },
    {
      label: 'Dark gray',
      color: '#333',
      contrastColor: '#ccc',
    },
    {
      label: 'Black',
      color: '#121212',
      contrastColor: '#fff',
    },
  ],
  plugins: [
    HstVue(),
  ],
  // NOTICE:
  // Histoire force-overrides `vite.build.rollupOptions.output.manualChunks` to lump every
  // `node_modules` module into a single `vendor-*.js`. On this project that produces a
  // 28+ MiB chunk that breaks Cloudflare Workers' 25 MiB per-asset limit.
  //
  // Source: node_modules/histoire/dist/node/build.js:122-132 (manualChunks() => 'vendor').
  // Escape hatch: histoire whitelists `build.excludeFromVendorsChunk` against every id
  // before assigning 'vendor', so matched modules fall back to Rollup's default graph
  // chunking. We exclude all `node_modules` so chunks are sized by import graph instead
  // of one mega vendor — no per-dep maintenance needed.
  build: {
    excludeFromVendorsChunk: [/\/node_modules\//],
  },
  vite: {
    base: '/ui/',
    plugins: [
      Info(),
      {
        name: 'airi:histoire-workbench',
        // NOTICE:
        // Load the preview defaults before Histoire reads the canvas preferences.
        // Histoire runs setupFile in the sandbox and loads workbench plugins after startup.
        // See @histoire/app/dist/bundle-main.js and histoire-app/src/app/stores/canvas.ts.
        // Remove this hook when Histoire exposes workbench styles and a default content fit setting.
        transform(code, id) {
          if (/\/@histoire\/app\/dist\/bundle-main\.js(?:\?|$)/.test(id))
            return `import '/stories/workbench'\n${code}`
        },
      },
    ],
    build: {
      target: 'esnext',
    },
  },
  // UI packages next to stage-ui keep their stories next to their components. This Histoire shows them too.
  storyMatch: [
    '**/*.story.vue',
    '../ui-panes/src/**/*.story.vue',
    '../ui-trace/src/**/*.story.vue',
  ],
  setupFile: {
    browser: 'stories/setup.ts',
    server: 'stories/setup.server.ts',
  },
  viteNodeTransformMode: {
    web: [
      /\.web\.vue$/,
      /\.web\.story\.vue$/,
    ],
  },
  tree: {
    groups: [
      {
        id: 'scenes',
        title: 'Scenes',
      },
      {
        id: 'scenarios',
        title: 'Scenarios',
      },
      {
        id: 'flux',
        title: 'Flux',
      },
      {
        id: 'design-system',
        title: 'Design System',
      },
      {
        id: 'common',
        title: 'Common',
      },
      {
        id: 'form',
        title: 'Form',
      },
      {
        id: 'dialogs',
        title: 'Dialogs',
      },
      {
        id: 'menu',
        title: 'Menu',
      },
      {
        id: 'misc',
        title: 'Misc',
      },
      {
        id: 'data-pane',
        title: 'Data Pane',
      },
      {
        id: 'widgets',
        title: 'Widgets',
      },
      {
        id: 'chat',
        title: 'Chat',
      },
      {
        id: 'gadgets',
        title: 'Gadgets',
      },
      {
        id: 'physics',
        title: 'Physics',
      },
      {
        id: 'graphics',
        title: 'Graphics',
      },
      {
        id: 'providers',
        title: 'Providers',
      },
      {
        id: 'devtools',
        title: 'Devtools',
      },
    ],
  },
})
