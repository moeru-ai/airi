/* eslint-disable no-template-curly-in-string */

import type { Configuration } from 'electron-builder'

import { execSync } from 'node:child_process'
import { cp, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { env } from 'node:process'

import { Arch } from 'electron-builder'
import { isMacOS } from 'std-env'

import { verifyMemoryRelease } from './src/main/services/airi/memory-release'

function hasXcode26OrAbove() {
  if (!isMacOS)
    return false
  try {
    const output = execSync('xcodebuild -version')
      .toString()

      .match(/Xcode (\d+)/)
    if (!output)
      return false
    return Number.parseInt(output[1], 10) >= 26
  }
  catch {
    return false
  }
}

/**
 * Determine whether to use the .icon format for the macOS app icon based on the
 * Xcode version while building.
 * This is friendly to developers whose macOS and/or Xcode versions are below 26.
 */
const useIconFormattedMacAppIcon = hasXcode26OrAbove()
if (!useIconFormattedMacAppIcon) {
  console.warn('[electron-builder/config] Warning: Xcode version is below 26. Using .icns format for macOS app icon.')
}
else {
  // NOTICE: This success-path message intentionally uses stderr via `console.warn`.
  // The artifact metadata CLI imports this config and is used in GitHub Actions
  // command substitution for `GITHUB_ENV`; writing this log to stdout would break
  // machine-readable output such as `BUNDLE_NAME=$(...)`.
  console.warn('[electron-builder/config] Xcode version is 26 or above. Using .icon format for macOS app icon.')
}

export default {
  // `build.appId` in `package.json` sets the app ID, and it overrides this file. The ergosphere-it CLI reads its product
  // ID only from there, and the release store channels belong to `ai.moeru.airi`.
  productName: 'AIRI',
  directories: {
    output: 'dist',
    buildResources: 'build',
  },
  // // For self-publishing, testing, and distribution after modified the code without access to
  // // an Apple Developer account, comment and uncomment the following lines.
  // // Later on when you obtained one, you can set up the necessary certificates and provisioning
  // // profiles to enable these security features.
  // //
  // // https://www.bigbinary.com/blog/code-sign-notorize-mac-desktop-app
  // // https://kilianvalkhof.com/2019/electron/notarizing-your-electron-application/
  // afterSign: async (context) => {
  //   const { electronPlatformName, appOutDir } = context
  //   if (electronPlatformName !== 'darwin')
  //     return
  //   if (env.CI !== 'true') {
  //     console.warn('Skipping notarizing step. Packaging is not running in CI')
  //     return
  //   }

  //   const appName = context.packager.appInfo.productFilename
  //   await notarize({
  //     appPath: `${appOutDir}/${appName}.app`,
  //     teamId: env.APPLE_DEVELOPER_TEAM_ID!,
  //     appleId: env.APPLE_DEVELOPER_APPLE_ID!,
  //     appleIdPassword: env.APPLE_DEVELOPER_APPLE_APP_SPECIFIC_PASSWORD!,
  //   })
  // },
  files: [
    'out/**',
    'resources/**',
    'package.json',
    // NOTICE: Exclude npm `electron` package from app payload.
    // Electron runtime is already provided by the outer app bundle; bundling a nested
    // `node_modules/electron/dist/Electron.app` makes electron-builder deep-sign it and
    // fails on non-code resources (for example `locale.pak`) with timestamp/signing errors.
    '!**/node_modules/electron{,/**}',
    // Workspace hoisting exposes build tools to electron-builder's file walk.
    // The packaged app has no runtime import of these tools.
    '!**/node_modules/@rolldown{,/**}',
    '!**/node_modules/rolldown{,/**}',
    '!**/node_modules/lightningcss{,/**}',
    '!**/node_modules/lightningcss-*{,/**}',
    '!**/node_modules/fsevents{,/**}',
    // Transformers runs inside browser workers in the desktop app. Sharp is its
    // Node-only image backend and has no packaged main-process consumer.
    '!**/node_modules/sharp{,/**}',
    '!**/node_modules/@img/sharp-*{,/**}',
    // uiohook-napi loads the selected prebuild. Its bundled libuiohook C source is
    // only used to build that binary and does not participate in runtime loading.
    '!**/node_modules/uiohook-napi/libuiohook{,/**}',
    '!**/.vscode/*',
    '!src/**/*',
    '!**/node_modules/**/{CHANGELOG.md,README.md,README,readme.md,readme}',
    '!**/node_modules/**/{.turbo,test,src,__tests__,tests,example,examples}',
    '**/node_modules/debug/**/*',
    '**/node_modules/superjson/**/*',
    '!electron.vite.config.{js,ts,mjs,cjs}',
    '!vite.config.{js,ts,mjs,cjs}',
    '!uno.config.{js,ts,mjs,cjs}',
    '!{.eslintcache,eslint.config.ts,.yaml,CHANGELOG.md,README.md}',
    '!{.env,.env.*,.npmrc,pnpm-lock.yaml}',
    '!{tsconfig.json}',
  ],
  asar: true,
  asarUnpack: [
    '**/*.node',
    '**/node_modules/@auv-js/cli-*/bin/**',
  ],
  async afterPack({ electronPlatformName, appOutDir, arch }) {
    const bundled = env.AIRI_MEMORY_BUNDLE
    const root = bundled ?? env.AIRI_MEMORY_TEST_ROOT
    const digest = bundled ? env.MAIN_VITE_MEMORY_SHA256 : env.AIRI_MEMORY_TEST_SHA256
    if (!root && !digest && !env.MAIN_VITE_MEMORY_SHA256)
      return
    if (!root || !digest || electronPlatformName !== 'win32' || arch !== Arch.x64)
      throw new Error('Memory packaging requires a complete Windows x64 release')
    if (bundled && (env.AIRI_MEMORY_TEST_ROOT || env.AIRI_MEMORY_TEST_SHA256 || env.MAIN_VITE_MEMORY_TEST_SHA256))
      throw new Error('Cannot combine private and test memory builds')
    if (bundled) {
      const main = await readFile(join('out', 'bundle', 'main', 'index.mjs'), 'utf8')
      if (!main.includes(digest))
        throw new Error('The desktop build does not pin this memory release')
    }
    // The normal resource filter drops the runtime's own node_modules.
    await verifyMemoryRelease(root, digest)
    const target = join(appOutDir, 'resources', 'memory-runtime')
    await cp(root, target, { recursive: true, force: false, errorOnExist: true })
    await verifyMemoryRelease(target, digest)
  },
  extraResources: [
    {
      from: 'resources',
      to: 'memory-host',
      filter: ['memory-service.mjs', 'local-memory.mjs'],
    },
    {
      from: '../../engines/stage-tamagotchi-godot/out/${os}',
      to: 'godot-stage',
      filter: ['**/*'],
    },
  ],
  extraMetadata: {
    // CI names each build in `ERGOSPHERE_IT_VERSION`, for example `0.13.1-nightly.45.1bf946f`. The installer and its
    // electron-updater feed must have the version of the installer manifest, so the app takes the installer.
    ...(env.ERGOSPHERE_IT_VERSION ? { version: env.ERGOSPHERE_IT_VERSION } : {}),
    name: 'ai.moeru.airi',
    main: 'out/launcher/index.mjs',
    homepage: 'https://airi.moeru.ai/docs/',
    repository: 'https://github.com/moeru-ai/airi',
    license: 'MIT',
  },
  win: {
    executableName: 'airi',
    // NOTICE: Keep `channel: 'latest-${arch}'` for architecture-aware updater metadata.
    // electron-builder expands `${arch}` at publish-time (for example: `latest-x64`, `latest-arm64`),
    // and electron-updater later consumes that expanded channel to resolve platform-specific *.yml files.
    // This prevents cross-arch lookups such as arm64 clients reading x64 metadata.
    publish: {
      provider: 'github',
      owner: 'moeru-ai',
      repo: 'airi',
      channel: 'latest-${arch}',
    },
  },
  nsis: {
    artifactName: '${productName}-${version}-windows-${arch}-setup.${ext}',
    shortcutName: '${productName}',
    uninstallDisplayName: '${productName}',
    createDesktopShortcut: 'always',
    deleteAppDataOnUninstall: true,
    oneClick: false,
    allowToChangeInstallationDirectory: true,
    runAfterFinish: true,
  },
  mac: {
    entitlements: 'build/entitlements.mac.plist',
    entitlementsInherit: 'build/entitlements.mac.plist',
    // NOTICE: Same channel rule as Windows. Keep `${arch}` here so generated metadata resolves
    // to architecture-specific update feeds on macOS (for example: `latest-x64-mac.yml`, `latest-arm64-mac.yml`).
    publish: {
      provider: 'github',
      owner: 'moeru-ai',
      repo: 'airi',
      // NOTICE: `channel: 'latest-${arch}'` matters because electron-builder expands
      // `${arch}` before it writes any publish metadata, and electron-updater later
      // reuses that expanded channel string when deciding which `*.yml` file to fetch.
      //
      // Without this, the updater would look for `latest-mac.yml` for both x64 and arm64 macOS builds,
      // which means the x64 build would be used for arm64 (Apple Silicon) users, causing suboptimal performance and higher resource usage. By embedding `${arch}`
      // into the channel name, we ensure that the updater looks for `latest-x64-mac.yml` and `latest-arm64-mac.yml` respectively.
      //
      // This is how channel name was constructed:
      //
      // 1. `expandPublishConfig(...)` expands string values in the publish config.
      //    That is where `latest-${arch}` becomes `latest-x64` or `latest-arm64`.
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/app-builder-lib/src/publish/PublishManager.ts#L521-L532
      //
      // 2. The expanded publish config is written into `app-update.yml`.
      //    The packaged app therefore carries `channel: latest-x64` or
      //    `channel: latest-arm64`, not the literal template string.
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/app-builder-lib/src/publish/PublishManager.ts#L93-L96
      //
      // 3. electron-builder also uses that expanded channel when generating update
      //    metadata files. `getUpdateInfoFileName(channel, packager, arch)` builds the
      //    filename as:
      //      `${channel}${osSuffix}${getArchPrefixForUpdateFile(arch, packager)}.yml`
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/app-builder-lib/src/publish/updateInfoBuilder.ts#L65-L68
      //
      // 4. For macOS, `osSuffix` is `-mac` and `getArchPrefixForUpdateFile(...)`
      //    returns an empty string. So:
      //      `latest-x64`   -> `latest-x64-mac.yml`
      //      `latest-arm64` -> `latest-arm64-mac.yml`
      //    This is the publish-time side of the behavior.
      //
      // 5. At runtime, electron-updater reads the embedded `app-update.yml` and takes
      //    its `channel` value. It does not reconstruct `latest-${arch}` itself; it
      //    consumes the already-expanded value from step 2.
      //
      // 6. `Provider.getChannelFilePrefix()` appends the platform suffix:
      //    - macOS -> `-mac`
      //    - Windows -> ``
      //    - Linux x64 -> `-linux`
      //    - Linux non-x64 -> `-linux-${arch}`
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/electron-updater/src/providers/Provider.ts#L44-L52
      //
      // 7. `getCustomChannelName(channel)` then returns:
      //      `${channel}${this.getChannelFilePrefix()}`
      //    So the updater turns:
      //      `latest-x64`   -> `latest-x64-mac`
      //      `latest-arm64` -> `latest-arm64-mac`
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/electron-updater/src/providers/Provider.ts#L58-L60
      //
      // 8. GitHubProvider passes that channel name into `getChannelFilename(channel)`,
      //    which simply appends `.yml`, so the final lookup becomes:
      //      `latest-x64-mac.yml`
      //      `latest-arm64-mac.yml`
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/electron-updater/src/util.ts#L27-L29
      //    https://github.com/electron-userland/electron-builder/blob/ed422f36540a93e9bd2a19bc7a5e729bf2b033ea/packages/electron-updater/src/providers/GitHubProvider.ts#L132-L145
      //
      // Resulting filenames with this config:
      // - macOS x64 -> `latest-x64-mac.yml`
      // - macOS arm64 -> `latest-arm64-mac.yml`
      // - Windows x64 -> `latest-x64.yml`
      // - Linux x64 -> `latest-x64-linux.yml`
      // - Linux arm64 -> `latest-arm64-linux-arm64.yml`
      channel: 'latest-${arch}',
    },
    extendInfo: {
      NSAppleEventsUsageDescription: 'AIRI uses Automation to control apps for computer-use tasks.',
      NSMicrophoneUsageDescription: 'AIRI requires microphone access for voice interaction',
      NSSpeechRecognitionUsageDescription: 'AIRI uses Apple Speech to transcribe voice interactions on this device',
      NSCameraUsageDescription: 'AIRI requires camera access for vision understanding',
      NSBluetoothAlwaysUsageDescription: 'AIRI uses Bluetooth to read game controller input',
    },
    // For self-publishing, testing, and distribution after modified the code without access to
    // an Apple Developer account, comment and uncomment the following 4 lines.
    // Later on when you obtained one, you can set up the necessary certificates and provisioning
    // profiles to enable these security features.
    // hardenedRuntime: false,
    hardenedRuntime: true,
    // notarize: false,
    notarize: true,
    executableName: 'airi',
    icon: useIconFormattedMacAppIcon ? 'icon.icon' : 'icon.icns',
  },
  dmg: {
    artifactName: '${productName}-${version}-darwin-${arch}.${ext}',
  },
  linux: {
    // AUR packages and Arch users install the `pacman` package. Other distributions can run the AppImage.
    target: [
      'deb',
      'rpm',
      'pacman',
      'AppImage',
    ],
    // NOTICE: Same channel rule as Windows/macOS. Keep `${arch}` to avoid x64/arm64 feed collisions on Linux.
    publish: {
      provider: 'github',
      owner: 'moeru-ai',
      repo: 'airi',
      channel: 'latest-${arch}',
    },
    category: 'Utility',
    synopsis: 'AI VTuber/Waifu chatbot app inspired by Neuro-sama.',
    description: 'AIRI is an AI VTuber/Waifu chatbot supporting Live2D/VRM avatars, featuring human-like interactions and modular stage-based rendering.',
    executableName: 'airi',
    artifactName: '${productName}-${version}-linux-${arch}.${ext}',
    icon: 'build/icons/icon.png',
  },
  appImage: {
    artifactName: '${productName}-${version}-linux-${arch}.${ext}',
  },
  pacman: {
    // NOTICE:
    // The default depends name `http-parser` and `libappindicator-gtk3`. Arch removed both, so `pacman -U` fails.
    // Source: getDefaultDepends in app-builder-lib/out/targets/FpmTarget.js.
    // Remove it when electron-builder updates its pacman defaults.
    // This list comes from `ldd`, plus the libraries that Electron loads at run time.
    depends: [
      'alsa-lib',
      'at-spi2-core',
      'gtk3',
      'libcups',
      'libnotify',
      'libsecret',
      'libxkbcommon',
      'libxss',
      'libxt',
      'libxtst',
      'mesa',
      'nspr',
      'nss',
      'util-linux-libs',
      'xdg-utils',
    ],
  },
  rpm: {
    // NOTICE:
    // Two Electron rpm packages conflict on the same `/usr/lib/.build-id` links, so one of them fails to install.
    // rpmbuild creates these links for each ELF file. Electron ships the same Chromium binaries in each app.
    // https://github.com/jordansissel/fpm/issues/1503, https://github.com/jgraph/drawio-desktop/issues/259
    // Remove it when fpm stops the creation of build-id links by default.
    fpm: ['--rpm-rpmbuild-define', '_build_id_links none'],
  },
  npmRebuild: false,

} satisfies Configuration
