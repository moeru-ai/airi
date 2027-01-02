import type { IncomingMessage, ServerResponse } from 'node:http'

import type { Plugin as VitePlugin } from 'vite'

import type { ViteManifestEntry } from './src/modules/pwa-precache'

import process, { cwd, env } from 'node:process'

import { Buffer } from 'node:buffer'
import { execSync } from 'node:child_process'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'

import VueI18n from '@intlify/unplugin-vue-i18n/vite'
import messages from '@proj-airi/i18n/locales'
import templateCompilerOptions from '@tresjs/core/template-compiler-options'
import Vue from '@vitejs/plugin-vue'
import Unocss from 'unocss/vite'
import Basemove, { createS3Provider } from 'unplugin-basemove/vite'
import Info from 'unplugin-info/vite'
import Yaml from 'unplugin-yaml/vite'
import Mkcert from 'vite-plugin-mkcert'
import VueDevTools from 'vite-plugin-vue-devtools'
import Layouts from 'vite-plugin-vue-layouts'
import VueMacros from 'vue-macros/vite'
import VueRouter from 'vue-router/vite'

import { tryCatch } from '@moeru/std'
import { localeRemap, serializeStartupFallbackLocales } from '@proj-airi/i18n'
import { paraformerBilingualZhEn, xAsrBilingualZhEnInt8, zipformerMultilingual } from '@proj-airi/provider-inference/sherpaw-transcription/models'
import { createSettingsSearch } from '@proj-airi/stage-pages/vite/settings-search'
import { sentrySourceMaps } from '@proj-airi/stage-shared/analytics/sentry-vite'
import { speakerModel } from '@proj-airi/stage-shared/speaker-model'
import { kwsModel } from '@proj-airi/stage-ui/libs/voice/kws-model-info'
import { recipeSigningKeys } from '@proj-airi/stage-ui/vite/recipe-signing-keys'
import { Download } from '@proj-airi/unplugin-fetch/vite'
import { DownloadLive2DSDK } from '@proj-airi/unplugin-live2d-sdk/vite'
import { Sherpaw } from '@proj-airi/vite-plugin-sherpaw'
import { LFS, SpaceCard } from 'hfup/vite'
import { defineConfig } from 'vite'
import { VitePWA } from 'vite-plugin-pwa'

import { extractShellResources, filterShellPrecache } from './src/modules/pwa-precache'
import { handleBffRequest } from './src/worker/index'

const stageUIAssetsRoot = resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-ui', 'src', 'assets'))
const sharedCacheDir = resolve(join(import.meta.dirname, '..', '..', '.cache'))
const settingsSearch = createSettingsSearch()
const bffUpstreamApiUrl = env.VITE_SERVER_URL || 'https://api.airi.build'
const isBffDevMode = env.VITE_AUTH_MODE === 'bff'
const pwaManifest = {
  name: 'AIRI',
  short_name: 'AIRI',
  icons: [
    {
      src: '/web-app-manifest-192x192.png',
      sizes: '192x192',
      type: 'image/png',
    },
    {
      src: '/web-app-manifest-512x512.png',
      sizes: '512x512',
      type: 'image/png',
    },
    {
      purpose: 'maskable',
      sizes: '192x192',
      src: '/maskable_icon_x192.png',
      type: 'image/png',
    },
    {
      purpose: 'maskable',
      sizes: '512x512',
      src: '/maskable_icon_x512.png',
      type: 'image/png',
    },
  ],
}
const pwaIncludedAssets = ['favicon.svg', 'apple-touch-icon.png']
const pwaShellResources = [
  ...pwaIncludedAssets,
  'manifest.webmanifest',
  ...pwaManifest.icons.map(icon => icon.src),
]

function hasFlagEnableMkcert(): boolean {
  if (process.argv.includes('--mkcert')) {
    return true
  }
  if (env.STAGE_WEB_ENABLE_MKCERT === 'true') {
    return true
  }

  return false
}

export default defineConfig({
  optimizeDeps: {
    exclude: [
      // Internal Packages
      '@proj-airi/stage-ui/*',
      '@proj-airi/drizzle-duckdb-wasm',
      '@proj-airi/drizzle-duckdb-wasm/*',

      // Static Assets: Models, Images, etc.
      'public/assets/*',

      // Live2D SDK
      '@framework/live2dcubismframework',
      '@framework/math/cubismmatrix44',
      '@framework/type/csmvector',
      '@framework/math/cubismviewmatrix',
      '@framework/cubismdefaultparameterid',
      '@framework/cubismmodelsettingjson',
      '@framework/effect/cubismbreath',
      '@framework/effect/cubismeyeblink',
      '@framework/model/cubismusermodel',
      '@framework/motion/acubismmotion',
      '@framework/motion/cubismmotionqueuemanager',
      '@framework/type/csmmap',
      '@framework/utils/cubismdebug',
      '@framework/model/cubismmoc',
    ],
    // NOTICE:
    // Only workers import these packages, and the dependency scanner does not follow `new Worker(new URL(...))`.
    // Vite then optimizes them when a worker first loads and reloads the page, which stops a voice enrollment.
    // Source: Vite's `vite:dep-scan` plugin.
    // Remove when the scanner follows worker entries.
    include: [
      '@huggingface/transformers',
      '@moeru/eventa/adapters/webworkers/worker',
    ],
  },
  resolve: {
    dedupe: ['vue-router'],
    alias: {
      '@proj-airi/server-sdk': resolve(join(import.meta.dirname, '..', '..', 'packages', 'server-sdk', 'src')),
      '@proj-airi/i18n': resolve(join(import.meta.dirname, '..', '..', 'packages', 'i18n', 'src')),
      '@proj-airi/stage-ui': resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-ui', 'src')),
      '@proj-airi/stage-pages': resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-pages', 'src')),
      '@proj-airi/stage-shared': resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-shared', 'src')),
      '@proj-airi/stage-layouts': resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-layouts', 'src')),
    },
  },
  server: {
    ...(isBffDevMode
      ? {
          proxy: {
            '/ws': {
              target: bffUpstreamApiUrl,
              changeOrigin: true,
              ws: true,
            },
            '/api/v1/audio/speech/ws': {
              target: bffUpstreamApiUrl,
              changeOrigin: true,
              ws: true,
            },
          },
        }
      : {}),
    fs: {
      // To mute errors like:
      //   The request id ".../node_modules/@fontsource/sniglet/files/sniglet-latin-400-normal.woff" is outside of Vite serving allow list.
      //
      // See: https://vite.dev/config/server-options#server-fs-strict
      strict: false,
    },
    warmup: {
      clientFiles: [
        `${resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-ui', 'src'))}/*.vue`,
        `${resolve(join(import.meta.dirname, '..', '..', 'packages', 'stage-pages', 'src'))}/*.vue`,
      ],
    },
  },
  build: {
    manifest: true,
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              // Keep startup dependencies out of the entry map to stay below the 25 MiB Cloudflare asset limit.
              // Group by package or npm scope after the last node_modules segment in pnpm paths.
              debugName: 'startup-dependencies',
              tags: ['$initial'],
              test: /\/node_modules\//,
              name: id => id.split('/node_modules/').at(-1)?.split('/')[0] ?? null,
              // Leave smaller groups to automatic splitting to limit startup requests.
              minSize: 128 * 1024,
            },
          ],
        },
        chunkFileNames: (chunkInfo) => {
          const containsAnalyticsModule = chunkInfo.moduleIds.some((moduleId) => {
            const normalizedModuleId = moduleId.replaceAll('\\', '/').toLowerCase()
            return ['analytics', 'posthog'].some(name => normalizedModuleId.includes(name))
          })

          // Only analytics/provider chunks receive the manual neutral mapping;
          // all unrelated chunks retain Vite's readable default naming.
          return containsAnalyticsModule
            ? 'assets/auxiliary-[hash].js'
            : 'assets/[name]-[hash].js'
        },
      },
    },
    sourcemap: true,
  },
  worker: {
    format: 'es',
    rollupOptions: {
      output: {
        inlineDynamicImports: false,
      },
    },
  },

  plugins: [
    ...(isBffDevMode
      ? [{
        name: 'airi-web-bff-dev',
        configureServer(server) {
          server.middlewares.use(async (req: IncomingMessage, res: ServerResponse, next: () => void) => {
            const rawUrl = req.url ?? '/'
            const pathname = rawUrl.split('?')[0] ?? '/'
            const isBffPath = pathname.startsWith('/bff/')
              || pathname === '/api'
              || pathname.startsWith('/api/')
              || pathname === '/cloud'
              || pathname.startsWith('/cloud/')
            if (!isBffPath || req.headers.upgrade) {
              next()
              return
            }

            const host = req.headers.host || 'localhost:5173'
            const isEncrypted = 'encrypted' in req.socket && Boolean((req.socket as { encrypted?: boolean }).encrypted)
            const protocol = isEncrypted ? 'https' : 'http'
            const headers = new Headers()
            for (const [key, value] of Object.entries(req.headers)) {
              if (typeof value === 'string')
                headers.set(key, value)
              else if (Array.isArray(value))
                headers.set(key, value.join(', '))
            }

            const method = req.method || 'GET'
            const chunks: Uint8Array[] = []
            if (method !== 'GET' && method !== 'HEAD') {
              for await (const chunk of req)
                chunks.push(typeof chunk === 'string' ? new TextEncoder().encode(chunk) : chunk)
            }
            const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined
            const webRequest = new Request(`${protocol}://${host}${rawUrl}`, { method, headers, body })
            const webResponse = await handleBffRequest(webRequest, {
              UPSTREAM_API_URL: bffUpstreamApiUrl,
              // The public keys of signed recipes come from this address too, also when only an `.env` file has it.
              UPSTREAM_CLOUD_URL: server.config.env.VITE_CLOUD_URL || 'https://cloud.airi.build',
            })
            if (!webResponse) {
              next()
              return
            }

            res.statusCode = webResponse.status
            for (const [key, value] of webResponse.headers.entries()) {
              const lower = key.toLowerCase()
              // Node fetch decodes compressed bodies, so forwarding encoding/length headers corrupts responses.
              if (lower !== 'set-cookie' && lower !== 'content-encoding' && lower !== 'content-length')
                res.setHeader(key, value)
            }
            const setCookies = webResponse.headers.getSetCookie()
            if (setCookies.length > 0)
              res.setHeader('set-cookie', setCookies)

            if (webResponse.body) {
              const reader = webResponse.body.getReader()
              const cancelReader = () => {
                void reader.cancel().catch(() => {})
              }
              res.once('close', cancelReader)
              try {
                while (true) {
                  const { done, value } = await reader.read()
                  if (done)
                    break
                  if (!res.write(value))
                    await once(res, 'drain')
                }
              }
              finally {
                res.off('close', cancelReader)
                reader.releaseLock()
                if (!res.writableEnded)
                  res.end()
              }
            }
            else {
              res.end()
            }
          })
        },
      } satisfies VitePlugin]
      : []),
    {
      name: 'airi-startup-locales',
      transformIndexHtml: html => html.replace('__AIRI_STARTUP_LOCALES__', serializeStartupFallbackLocales(messages, localeRemap)),
    },
    ...(
      hasFlagEnableMkcert()
        ? [Mkcert((() => {
            // Workaround: plugin's bundled downloader has a feaxios bug, prefer system mkcert
            const command = process.platform === 'win32' ? 'where' : 'which'

            const { data } = tryCatch(() => ({ mkcertPath: execSync(`${command} mkcert`, { stdio: 'pipe' }).toString().trim().split(/\r?\n/)[0] }))
            return data
          })())]
        : []
    ),

    Info(),

    Yaml(),

    settingsSearch.plugin,

    // A test mounts no signed recipe, so it asks Cloud for no key.
    ...(env.VITEST ? [] : [recipeSigningKeys()]),

    VueMacros({
      plugins: {
        vue: Vue({
          include: [/\.vue$/, /\.md$/],
          ...templateCompilerOptions,
        }),
        vueJsx: false,
      },
      betterDefine: false,
    }),

    VueRouter({
      extensions: ['.vue', '.md'],
      dts: resolve(import.meta.dirname, 'src/typed-router.d.ts'),
      importMode: 'async',
      routesFolder: [
        resolve(import.meta.dirname, 'src', 'pages'),
        resolve(import.meta.dirname, '..', '..', 'packages', 'stage-pages', 'src', 'pages'),
      ],
      exclude: ['**/components/**'],
      extendRoute: settingsSearch.extendRoute,
    }),

    // https://github.com/JohnCampionJr/vite-plugin-vue-layouts
    Layouts({
      layoutsDirs: [
        resolve(import.meta.dirname, 'src', 'layouts'),
        resolve(import.meta.dirname, '..', '..', 'packages', 'stage-layouts', 'src', 'layouts'),
      ],
    }),

    // https://github.com/antfu/unocss
    // see uno.config.ts for config
    Unocss(),

    // https://github.com/antfu/vite-plugin-pwa
    // NOTICE:
    // The plugin must stay registered in dev — `src/modules/pwa.ts` imports
    // the `virtual:pwa-register` module the plugin synthesises, and dropping
    // the plugin breaks Vite's import-analysis with a "Failed to resolve
    // import" error.
    // SW generation in dev is already disabled by `devOptions.enabled:
    // false` (the plugin's own default). So new SWs do NOT register from
    // `pnpm dev` alone — but a previously-registered SW (e.g. from an
    // earlier `vite preview` / `vite build`) lives on per-origin in the
    // browser and keeps intercepting fetches even in dev. To recover from
    // that state, unregister via DevTools → Application → Storage → Clear
    // site data.
    ...(env.TARGET_HUGGINGFACE_SPACE
      ? []
      : [VitePWA({
          registerType: 'prompt',
          includeAssets: pwaIncludedAssets,
          manifest: pwaManifest,
          workbox: {
            maximumFileSizeToCacheInBytes: 64 * 1024 * 1024,
            // Include public shell resources before the transform checks them. Plugin-added entries run after transforms.
            globPatterns: ['**/*'],
            // The WebAssembly files are over 80% of the build (DuckDB alone ships
            // three variants and a browser loads one). Precaching them downloads
            // them all at install, so they are cached on first use instead.
            globIgnores: ['**/*.wasm', '**/*.map', '.vite/**/*'],
            runtimeCaching: [
              {
                urlPattern: ({ url }) => url.pathname.endsWith('.wasm'),
                // The file names carry a content hash, so a cached file never goes stale.
                handler: 'CacheFirst',
                options: {
                  cacheName: 'wasm',
                  expiration: { maxEntries: 8 },
                },
              },
            ],
            manifestTransforms: [async (entries) => {
              const distPath = resolve(import.meta.dirname, 'dist')
              const manifestPath = resolve(distPath, '.vite/manifest.json')
              const viteManifest = JSON.parse(await readFile(manifestPath, 'utf8')) as Record<string, ViteManifestEntry>
              const html = await readFile(resolve(distPath, 'index.html'), 'utf8')

              return {
                manifest: filterShellPrecache(
                  entries,
                  viteManifest,
                  [...pwaShellResources, ...extractShellResources(html), './', 'index.html'],
                  ['src/pages/index.vue', 'src/modules/pwa.ts'],
                ),
                warnings: [],
              }
            }],
            // Cloudflare redirects /index.html to /. Cache the canonical response
            // so navigation fallbacks never replay a redirected response.
            modifyURLPrefix: { 'index.html': './' },
            navigateFallback: './',
            navigateFallbackDenylist: [
              /^\/docs\//,
              /^\/ui\//,
              /^\/remote-assets\//,
              /^\/api\//,
              /^\/bff\//,
              /^\/cloud\//,
              /^\/ws\//,
            ],
          },
        })]),

    // https://github.com/intlify/bundle-tools/tree/main/packages/unplugin-vue-i18n
    VueI18n({
      runtimeOnly: true,
      compositionOnly: true,
      fullInstall: true,
    }),

    // Browser tests mount short-lived apps. A delayed DevTools setup can run
    // after the test app is gone, so only load this plugin for the real app.
    ...(env.VITEST ? [] : [VueDevTools()]),

    // Web exposes pinned remote models. The browser downloads only the selected model.
    // The wake word and voiceprint models download when their features first prepare.
    Sherpaw({ models: [paraformerBilingualZhEn, zipformerMultilingual, xAsrBilingualZhEnInt8, kwsModel, speakerModel], cacheDir: sharedCacheDir }),
    DownloadLive2DSDK(),
    Download('https://dist.ayaka.moe/live2d-models/hiyori_free_zh.zip', 'hiyori_free_zh.zip', 'live2d/models', { parentDir: stageUIAssetsRoot, cacheDir: sharedCacheDir }),
    Download('https://dist.ayaka.moe/live2d-models/hiyori_pro_zh.zip', 'hiyori_pro_zh.zip', 'live2d/models', { parentDir: stageUIAssetsRoot, cacheDir: sharedCacheDir }),
    Download('https://dist.ayaka.moe/vrm-models/VRoid-Hub/AvatarSample-A/AvatarSample_A.vrm', 'AvatarSample_A.vrm', 'vrm/models/AvatarSample-A', { parentDir: stageUIAssetsRoot, cacheDir: sharedCacheDir }),
    Download('https://dist.ayaka.moe/vrm-models/VRoid-Hub/AvatarSample-B/AvatarSample_B.vrm', 'AvatarSample_B.vrm', 'vrm/models/AvatarSample-B', { parentDir: stageUIAssetsRoot, cacheDir: sharedCacheDir }),

    // HuggingFace Spaces
    LFS({ root: cwd(), extraGlobs: [
      // Scene & Models
      '*.vrm',
      '*.vrma',
      '*.hdr',
      '*.cmo3',
      // Images & Fonts
      '*.png',
      '*.jpg',
      '*.jpeg',
      '*.gif',
      '*.webp',
      '*.bmp',
      '*.ttf',
      '*.avif',
      // Tensorflow / MediaPipe task
      '*.task',
    ] }),
    SpaceCard({
      root: cwd(),
      title: 'AIRI: Virtual Companion',
      emoji: '🧸',
      colorFrom: 'pink',
      colorTo: 'pink',
      sdk: 'static',
      pinned: false,
      license: 'mit',
      models: [
        'onnx-community/whisper-base',
        'onnx-community/silero-vad',
      ],
      short_description: 'AI driven VTuber & Companion, supports Live2D and VRM.',
    }),

    // For the following example assets:
    //
    // dist/assets/ort-wasm-simd-threaded.jsep-B0T3yYHD.wasm                21,596.01 kB │ gzip: 5,121.95 kB
    // dist/assets/XiaolaiSC-Regular-SNWuh554.ttf                           22,183.94 kB
    // dist/assets/cjkFonts_allseto_v1.11-ByBdljxl.ttf                      31,337.14 kB
    // dist/assets/duckdb-coi-CSr8FQO4.wasm                                 32,320.49 kB │ gzip: 7,194.65 kB
    // dist/assets/duckdb-eh-BJOC5S4x.wasm                                  32,604.02 kB │ gzip: 7,133.37 kB
    // dist/assets/duckdb-mvp-8HYqhb4i.wasm                                 37,345.64 kB │ gzip: 8,099.69 kB
    //
    // they are too large to be able to put into deployments like Cloudflare Workers or Pages,
    // we need to upload them to external storage and use renderBuiltUrl to rewrite their URLs.
    ...((!env.S3_ENDPOINT || !env.S3_ACCESS_KEY_ID || !env.S3_SECRET_ACCESS_KEY)
      ? []
      : [
          Basemove({
            prefix: env.STAGE_WEB_WARP_DRIVE_PREFIX || 'proj-airi/stage-web/main/',
            include: [/\.wasm$/i, /\.ttf$/i, /\.vrm$/i, /\.zip$/i, /\.(?:data|metadata)$/i],
            manifest: true,
            clean: false,
            contentTypeBy: (filename: string) => {
              if (filename.endsWith('.wasm')) {
                return 'application/wasm'
              }
              if (filename.endsWith('.ttf')) {
                return 'font/ttf'
              }
              if (filename.endsWith('.metadata')) {
                return 'application/json'
              }
              if (filename.endsWith('.vrm') || filename.endsWith('.data')) {
                return 'application/octet-stream'
              }
              if (filename.endsWith('.zip')) {
                return 'application/zip'
              }
            },
            provider: createS3Provider({
              endpoint: env.S3_ENDPOINT,
              accessKeyId: env.S3_ACCESS_KEY_ID,
              secretAccessKey: env.S3_SECRET_ACCESS_KEY,
              region: env.S3_REGION,
              publicBaseUrl: env.WARP_DRIVE_PUBLIC_BASE ?? env.S3_ENDPOINT,
            }),
          }),
        ]),
    sentrySourceMaps({ project: 'web', authToken: env.SENTRY_AUTH_TOKEN }),
  ],
})
