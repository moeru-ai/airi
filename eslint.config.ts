import oxlint from 'eslint-plugin-oxlint'
import slop from 'eslint-plugin-slop'

import { defineConfig } from '@moeru/eslint-config'

const sharedRestrictedSyntax = [
  {
    message: 'Avoid `error instanceof Error ? error.message : ...`. Use `errorMessageFrom(error)` from \'@moeru/std\' (or `errorMessageFromUnknown(error, fallback)` from \'@proj-airi/stage-shared\'). Pair with `?? \'fallback\'` when a default is needed.',
    selector: 'ConditionalExpression[test.type=\'BinaryExpression\'][test.operator=\'instanceof\'][test.right.name=\'Error\'][consequent.type=\'MemberExpression\'][consequent.property.name=\'message\']',
  },
  {
    message: 'Omit TypeScript and JavaScript source extensions from relative imports, dynamic imports, and re-exports.',
    selector: [
      'ImportDeclaration[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
      'ExportNamedDeclaration[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
      'ExportAllDeclaration[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
      'ImportExpression[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
    ].join(', '),
  },
  'TSEnumDeclaration[const=true]',
  'TSExportAssignment',
]

const apiRestrictedSyntax = [
  {
    message: 'Do not mock internal project modules with vi.mock or vi.doMock. Inject the collaborator through the route, service, or factory boundary and pass a fake or spy in tests.',
    selector: 'CallExpression[callee.type=\'MemberExpression\'][callee.object.name=\'vi\'][callee.property.name=/^(mock|doMock)$/][arguments.0.type=\'Literal\'][arguments.0.value=/^(\\.|@proj-airi\\/|~)/]',
  },
  {
    message: 'Do not use vi.hoisted. If a test needs a collaborator spy, expose an explicit dependency injection point instead of hoisting module mocks.',
    selector: 'CallExpression[callee.type=\'MemberExpression\'][callee.object.name=\'vi\'][callee.property.name=\'hoisted\']',
  },
  {
    message: 'Omit TypeScript and JavaScript source extensions from relative imports, dynamic imports, and re-exports.',
    selector: [
      'ImportDeclaration[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
      'ExportNamedDeclaration[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
      'ExportAllDeclaration[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
      'ImportExpression[source.value=/^\\.{1,2}\\/.*\\.[cm]?[jt]sx?$/]',
    ].join(', '),
  },
]

const sharedRestrictedImportPaths = [
  {
    name: '@better-fetch/fetch',
    message: 'Use `ofetch` for HTTP requests. In a better-auth client plugin, type it with `BetterAuthClientPlugin` from `better-auth/client`.',
  },
  {
    name: 'awilix',
    message: 'Use `injeca` for dependency injection.',
  },
  {
    name: 'colorjs.io',
    message: 'Use `culori` for color parsing and conversion.',
  },
  {
    name: 'debug',
    message: 'Use `@guiiai/logg` and its debug log level.',
  },
  {
    name: 'localforage',
    message: 'Use the unstorage instance in `@proj-airi/stage-ui/database/storage`. Mount an IndexedDB store there and read and write raw values.',
  },
]

const honoJsonRestriction = {
  message: 'Use `ok`, `created`, `noContent`, `list`, or `paginated` from \'@proj-airi/backend-shared/http\'. See server/docs/ai/adr/2026-10-19-http-response-conventions.md for the exceptions.',
  selector: 'CallExpression[callee.type=\'MemberExpression\'][callee.object.type=\'Identifier\'][callee.object.name=/^(c|context)$/][callee.property.name=\'json\']',
}

const activeCardRuntimeRestrictions = [
  {
    message: 'Do not read `activeCard` or `activeCardId` in runtime code. Resolve settings for the conversation character through `useCharacterRuntimeConfig()` in `stores/character/runtime-config`.',
    selector: 'MemberExpression[property.type=\'Identifier\'][property.name=/^(activeCard|activeCardId)$/]',
  },
  {
    message: 'Do not destructure `activeCard` or `activeCardId` in runtime code. Resolve settings for the conversation character through `useCharacterRuntimeConfig()` in `stores/character/runtime-config`.',
    selector: 'ObjectPattern > Property[key.type=\'Identifier\'][key.name=/^(activeCard|activeCardId)$/]',
  },
]

const computerUseBoundaryImports = [
  {
    name: 'electron',
    message: 'computer-use-mcp must stay decoupled from Electron. Keep Electron host logic in apps/stage-tamagotchi.',
  },
  {
    name: 'vue',
    message: 'computer-use-mcp must stay decoupled from Vue. Keep UI logic in packages/stage-ui or apps/.',
  },
  {
    name: 'pinia',
    message: 'computer-use-mcp must stay decoupled from Pinia. Keep store logic in packages/stage-ui or apps/.',
  },
  {
    name: '@proj-airi/stage-ui',
    message: 'computer-use-mcp must not import from @proj-airi/stage-ui.',
  },
  {
    name: '@proj-airi/stage-tamagotchi',
    message: 'computer-use-mcp must not import from @proj-airi/stage-tamagotchi.',
  },
]

const computerUseBoundaryPatterns = [
  {
    group: [
      'electron/*',
      '@proj-airi/stage-ui/*',
      '@proj-airi/stage-tamagotchi/*',
      '**/apps/*',
      '**/apps/**',
      '**/packages/stage-ui',
      '**/packages/stage-ui/**',
    ],
    message: 'Keep provider, Electron, and UI dependencies outside services/computer-use-mcp.',
  },
]

const rawDayMsRestriction = {
  message: 'Avoid raw day millisecond literal 86400000. Import millisecondsInDay from \'date-fns/constants\'.',
  selector: 'Literal[value=86400000]',
}

const globalThisDefinePropertyRestriction = {
  message: 'Do not mock globalThis with Object.defineProperty in tests. Use an isolated worker or explicit boundary injection.',
  selector: 'CallExpression[callee.type=\'MemberExpression\'][callee.object.name=\'Object\'][callee.property.name=\'defineProperty\'][arguments.0.type=\'Identifier\'][arguments.0.name=\'globalThis\']',
}

export default defineConfig({
  masknet: false,
  // Load the root Oxlint plugin below. Package auto-detection depends on the virtual store location.
  oxlint: false,
  perfectionist: false,
  preferArrow: false,
  sonarjs: false,
  sortPackageJsonScripts: false,
  typescript: true,
  unocss: true,
  vue: true,
}, oxlint.configs['flat/recommended'], {
  ignores: [
    'eslint-suppressions.json',
    'cspell.config.yaml',
    'cspell.config.yml',
    'crowdin.yaml',
    'crowdin.yml',
    '**/assets/js/**',
    'packages/cloud-client/src/generated/**', // Hey API owns these files.
    'packages/cloud-client/openapi.yaml', // Generated from the Cloud protobuf contract.
    '**/assets/live2d/models/**',
    'apps/stage-tamagotchi/out/**',
    'apps/stage-tamagotchi-kirie/addons/**',
    'apps/stage-tamagotchi-kirie/tests/**/bin/**',
    'apps/stage-tamagotchi-kirie/tests/**/obj/**',
    'apps/stage-tamagotchi/src/bindings/**',
    'apps/stage-tamagotchi-electron/out/**',
    'apps/stage-tamagotchi-electron/src/renderer/bindings/**',
    '**/flatpak/**',
    '**/flatpak-repo/**',
    'apps/stage-pocket/ios/**',
    'apps/stage-pocket/android/**',
    '**/drizzle/**',
    '**/.astro/**',
    'docs/superpowers/**',
    '.agents/**',
    '.github/**',
    '.jj/**',
    'CLAUDE.md', // Skip the symbolic link
  ],
}, {
  name: 'airi/slop',
  files: ['**/*.{js,mjs,cjs,jsx,ts,mts,cts,tsx,vue}'],
  plugins: { slop },
  // Full inspection keeps editor and CI results independent of Git history.
  settings: { slop: { inspection: { mode: 'full' } } },
  rules: {
    'slop/max-comment-length': 'warn',
    'slop/no-chained-type-assertions': 'warn',
    // Product strings can use this punctuation.
    'slop/no-em-dash': 'off',
    'slop/no-jargon': 'warn',
    'slop/no-static-only-class': 'warn',
    'slop/no-trivial-functions': 'warn',
    // Named primitive aliases can express domain concepts.
    'slop/no-trivial-type-aliases': 'off',
    // The autofix workflow must preserve existing comment syntax.
    'slop/prefer-jsdoc': 'off',
  },
}, {
  files: ['**/*.{ts,tsx,mts,cts,vue}'],
  ignores: [
    '**/*.{test,spec,story}.{ts,tsx,mts,cts,vue}',
    '**/stories/**',
  ],
  rules: {
    'ts/no-explicit-any': 'error',
  },
}, {
  rules: {
    'antfu/import-dedupe': 'error',
    // TODO: remove this
    'depend/ban-dependencies': 'warn',
    'import/order': 'off',
    'markdown/require-alt-text': 'off',
    'no-console': ['error', { allow: ['warn', 'error', 'info'] }],
    'no-restricted-imports': ['error', {
      paths: sharedRestrictedImportPaths,
    }],
    // Catches the manual `error instanceof Error ? error.message : ...`
    // pattern AGENTS.md forbids. The selector matches a ConditionalExpression
    // whose test is `<x> instanceof Error` and whose consequent is `<x>.message`,
    // so it does NOT false-positive on `error instanceof Error ? error : new Error(...)`
    // (where the consequent is the error itself, not its `.message`). Antfu's
    // default no-restricted-syntax patterns are preserved alongside.
    'no-restricted-syntax': ['error', ...sharedRestrictedSyntax],
    'pnpm/json-enforce-catalog': 'off',
    'pnpm/json-valid-catalog': 'off',
    'pnpm/yaml-enforce-settings': 'off',
    // 'sonarjs/cognitive-complexity': 'off',
    // 'sonarjs/no-commented-code': 'off',
    // 'sonarjs/pseudo-random': 'off',
    'style/padding-line-between-statements': 'error',
    'vue/prefer-separate-static-class': 'off',
    'yaml/plain-scalar': 'off',
  },
}, {
  // These tests write records with localforage, as releases before the unstorage migration did.
  // They prove that the unstorage mounts read those records and that an earlier release reads new ones.
  files: [
    'packages/stage-ui/src/database/storage.browser.test.ts',
    'packages/stage-ui/src/database/repos/display-models.repo.browser.test.ts',
    'packages/stage-ui/src/database/repos/stickers.repo.browser.test.ts',
  ],
  rules: {
    'no-restricted-imports': 'off',
  },
}, {
  files: ['server/apps/api/**/*.ts'],
  rules: {
    'no-restricted-syntax': ['error', ...apiRestrictedSyntax],
  },
}, {
  // Routes answer through the typed success responses, so each body follows the HTTP response rules.
  files: ['server/apps/api/src/**/*.ts'],
  ignores: ['**/*.test.ts'],
  rules: {
    'no-restricted-syntax': ['error', ...apiRestrictedSyntax, honoJsonRestriction],
  },
}, {
  // All persisted settings and structured data in client stages must use `@proj-airi/stage-shared/storage`
  // (IndexedDB `profile-<id>` / `device` / `blobs`) instead of direct `localStorage` or VueUse `useLocalStorage`.
  // Only the storage runtime itself, OIDC/auth transport modules, and tests are exempted.
  files: [
    'packages/stage-*/src/**/*.{ts,tsx,vue}',
    'apps/stage-*/src/**/*.{ts,tsx,vue}',
    'apps/stage-tamagotchi-kirie/src-web/src/**/*.{ts,tsx,vue}',
  ],
  ignores: [
    '**/*.{test,spec,story}.{ts,tsx,vue}',
    'packages/stage-shared/src/storage/**',
    'packages/stage-shared/src/composables/**',
    'packages/stage-ui/src/stores/auth.ts',
    'packages/stage-ui/src/libs/auth*.ts',
    'apps/stage-tamagotchi/src/renderer/libs/electron-auth-backend.ts',
    'apps/stage-web/src/libs/web-bff-auth-backend.ts',
  ],
  rules: {
    'no-restricted-globals': ['error', {
      name: 'localStorage',
      message: 'Use `@proj-airi/stage-shared/storage` (`useProfileSetting`, `useDeviceSetting`, `useModelScopedSetting`) instead of direct `localStorage`.',
    }],
    'no-restricted-imports': ['error', {
      paths: [
        ...sharedRestrictedImportPaths,
        {
          name: '@vueuse/core',
          importNames: ['useLocalStorage'],
          message: 'Use `useProfileSetting` or `useDeviceSetting` from `@proj-airi/stage-shared/storage` instead of `useLocalStorage`.',
        },
        {
          name: '@proj-airi/stage-shared/composables',
          importNames: [
            'useLocalStorageManualReset',
            'useModelScopedLocalStorage',
            'useModelScopedLocalStorageManualReset',
            'useVersionedLocalStorage',
            'useVersionedLocalStorageManualReset',
          ],
          message: 'Use `@proj-airi/stage-shared/storage` (`useProfileSetting`, `useDeviceSetting`, `useModelScopedSetting`, `useVersionedProfileSetting`, `useVersionedDeviceSetting`) instead.',
        },
      ],
    }],
    'no-restricted-syntax': ['error', ...sharedRestrictedSyntax, {
      message: 'Use `@proj-airi/stage-shared/storage` instead of `window.localStorage` or `globalThis.localStorage`.',
      selector: 'MemberExpression[property.name=\'localStorage\']',
    }],
  },
}, {
  files: ['server/apps/auth/src/**/*.ts'],
  ignores: ['**/*.test.ts'],
  rules: {
    'no-restricted-syntax': ['error', ...sharedRestrictedSyntax, honoJsonRestriction],
  },
}, {
  // Runtime stores, services, and tools must resolve settings for the character of the turn
  // through `useCharacterRuntimeConfig()`, never by reading the global stage `activeCard` / `activeCardId`.
  // See docs/ai/adr/2026-12-17-character-scoped-runtime-and-window-selection.md.
  files: [
    'packages/stage-ui/src/stores/**/*.ts',
    'packages/stage-ui/src/services/**/*.ts',
    'packages/stage-ui/src/tools/**/*.ts',
    'apps/stage-tamagotchi/src/renderer/stores/**/*.ts',
    'apps/stage-tamagotchi-kirie/src-web/src/renderer/stores/**/*.ts',
  ],
  ignores: [
    '**/*.{test,spec,story}.ts',
    // Stage character owner and its explicit runtime/window bridges.
    'packages/stage-ui/src/stores/modules/airi-card.ts',
    'packages/stage-ui/src/stores/character/runtime-config.ts',
    'packages/stage-ui/src/stores/character/window-character.ts',
    'packages/stage-ui/src/stores/character/index.ts',
    'packages/stage-ui/src/stores/chat/session-store.ts',
    // Stage background store still reads the stage character until background ownership moves per character.
    'packages/stage-ui/src/stores/background.ts',
  ],
  rules: {
    'no-restricted-syntax': ['error', ...sharedRestrictedSyntax, ...activeCardRuntimeRestrictions],
  },
}, {
  files: ['services/computer-use-mcp/**/*.ts'],
  rules: {
    'no-restricted-imports': ['error', {
      paths: [...sharedRestrictedImportPaths, ...computerUseBoundaryImports],
      patterns: computerUseBoundaryPatterns,
    }],
    'no-restricted-syntax': ['error', ...sharedRestrictedSyntax, rawDayMsRestriction],
  },
}, {
  files: ['services/computer-use-mcp/**/*.test.ts'],
  rules: {
    'no-restricted-syntax': ['error', ...sharedRestrictedSyntax, rawDayMsRestriction, globalThisDefinePropertyRestriction],
  },
}, {
  ignores: [
    '**/*.md',
  ],
  rules: {
    'perfectionist/sort-imports': [
      'error',
      {
        groups: [
          'type-builtin',
          'type-import',
          'type-internal',
          ['type-parent', 'type-sibling', 'type-index'],
          'default-value-builtin',
          'named-value-builtin',
          'value-builtin',
          'default-value-external',
          'named-value-external',
          'value-external',
          'default-value-internal',
          'named-value-internal',
          'value-internal',
          ['default-value-parent', 'default-value-sibling', 'default-value-index'],
          ['named-value-parent', 'named-value-sibling', 'named-value-index'],
          ['wildcard-value-parent', 'wildcard-value-sibling', 'wildcard-value-index'],
          ['value-parent', 'value-sibling', 'value-index'],
          'side-effect',
          'style',
        ],
        newlinesBetween: 1,
      },
    ],
  },
})
