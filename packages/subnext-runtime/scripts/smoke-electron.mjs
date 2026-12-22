import assert from 'node:assert/strict'
import process from 'node:process'

import { realpathSync } from 'node:fs'
import { cp, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

import { errorMessageFrom } from '@moeru/std'
import { _electron } from 'playwright'

const { SubnextServer } = await import(new URL('../dist/server.mjs', import.meta.url).href)

/**
 * Packages an isolated Electron fixture and exercises the distributed browser client without Node integration.
 *
 * Call stack:
 * smoke -> electron-builder -> packaged Electron renderer -> Eventa WebSocket -> native Subnext
 */
async function smoke() {
  if (process.platform !== 'linux')
    throw new Error('This packaged renderer smoke currently runs on Linux.')
  const root = resolve(import.meta.dirname, '..')
  const repository = resolve(root, '../..')
  const desktopModules = join(repository, 'apps/stage-tamagotchi/node_modules')
  const electronRequire = createRequire(realpathSync(join(desktopModules, 'electron/package.json')))
  const builderRequire = createRequire(realpathSync(join(desktopModules, 'electron-builder/package.json')))
  const electronVersion = electronRequire('./package.json').version
  const electronBinary = electronRequire('./index.js')
  const { build, Platform } = builderRequire('./out/index.js')
  const directory = await mkdtemp(join(tmpdir(), 'airi-electron-memory-'))
  const project = join(directory, 'app')
  const token = 'example-electron-smoke-service-token-only'
  const server = new SubnextServer({ executable: join(root, 'out/runtime/server/airi-subnext'), dataDirectory: join(directory, 'data'), token, port: 0, origins: ['file://'] })
  let application
  try {
    const port = await server.ready()
    await cp(join(root, 'fixtures/electron'), project, { recursive: true })
    await cp(join(root, 'out/runtime/client'), join(project, 'client'), { recursive: true })
    await writeFile(join(project, 'package.json'), JSON.stringify({ name: 'airi-memory-smoke', version: '1.0.0', main: 'main.cjs', private: true, license: 'MIT', description: 'Packaged memory integration fixture', author: 'Example' }))
    await writeFile(join(project, 'connection.js'), `export const connection = ${JSON.stringify({ url: `ws://127.0.0.1:${port}`, token, profileId: 'electron-smoke' })}`)
    const output = join(directory, 'package')
    await build({
      projectDir: project,
      targets: Platform.LINUX.createTarget('dir'),
      publish: 'never',
      config: {
        appId: 'com.example.airi.memory-smoke',
        productName: 'Memory runtime smoke',
        directories: { output },
        electronVersion,
        electronDist: dirname(electronBinary),
        asar: true,
        npmRebuild: false,
        linux: { executableName: 'memory-smoke' },
      },
    })
    application = await _electron.launch({
      executablePath: join(output, 'linux-unpacked/memory-smoke'),
      args: ['--no-sandbox'],
      env: { ...process.env, AIRI_SMOKE_USER_DATA: join(directory, 'profile') },
    })
    const page = await application.firstWindow()
    page.on('console', message => console.info(message.text()))
    page.on('pageerror', error => console.error(error.message))
    await page.waitForURL('**/index.html')
    await page.locator('#result:not([data-state="pending"])').waitFor({ timeout: 30_000 })
    assert.equal(await page.locator('#result').getAttribute('data-state'), 'passed', await page.locator('#result').textContent())
    assert.equal(await application.evaluate(({ app }) => app.isPackaged), true)
    const result = JSON.parse(await page.locator('#result').textContent())
    assert.deepEqual(result, { recalled: true, isolated: true, forgotten: true })
    assert.equal(await page.evaluate(() => !('require' in globalThis) && !('process' in globalThis)), true)
    const report = { packaged: true, electronVersion, nodeIntegration: false, contextIsolation: true, chromiumSandbox: 'disabled for headless CI', ...result }
    if (process.env.AIRI_SMOKE_REPORT_DIR) {
      await mkdir(process.env.AIRI_SMOKE_REPORT_DIR, { recursive: true })
      await writeFile(join(process.env.AIRI_SMOKE_REPORT_DIR, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
    }
    console.info(JSON.stringify(report))
  }
  finally {
    await application?.close()
    await server.close()
    await rm(directory, { recursive: true, force: true })
  }
}

void smoke().catch((error) => {
  console.error(errorMessageFrom(error) ?? 'The packaged Electron memory smoke failed.')
  process.exitCode = 1
})
