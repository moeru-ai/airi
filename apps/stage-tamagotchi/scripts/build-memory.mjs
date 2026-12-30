import process from 'node:process'

import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { constants, copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'

import pins from './memory-inputs.json' with { type: 'json' }

// eslint-disable-next-line no-restricted-syntax -- Node runs the build script without a bundler.
import { stageInputs } from '../../../packages/local-memory/scripts/e5-inputs.ts'
// eslint-disable-next-line no-restricted-syntax -- The builder and desktop use the same verifier.
import { verifyMemoryRelease } from '../src/main/services/airi/memory-release.ts'

const app = resolve(import.meta.dirname, '..')
const engine = resolve(app, '../../packages/local-memory')
const hash = bytes => createHash('sha256').update(bytes).digest('hex')

function inventory(root) {
  const paths = readdirSync(root, { recursive: true }).map(path => path.replaceAll('\\', '/')).sort()
  const files = {}
  for (const name of paths) {
    const file = join(root, name)
    const stat = lstatSync(file)
    if (stat.isDirectory())
      continue
    if (!stat.isFile())
      throw new Error('Unexpected runtime entry')
    files[name] = hash(readFileSync(file))
  }
  return files
}

function dependencies(cache, root) {
  const modules = join(cache, 'node_modules')
  if (!existsSync(modules)) {
    const npm = join(process.execPath, '../node_modules/npm/bin/npm-cli.js')
    // A stopped install must never become the dependency cache.
    const pending = mkdtempSync(join(cache, 'npm-'))
    writeFileSync(join(pending, 'package.json'), JSON.stringify({ private: true, dependencies: pins.dependencies }), { flag: 'wx' })
    execFileSync(process.execPath, [
      npm,
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--registry=https://registry.npmjs.org',
      '--fetch-retries=2',
      '--fetch-retry-mintimeout=1000',
      '--fetch-retry-maxtimeout=5000',
      '--fetch-timeout=60000',
    ], { cwd: pending, stdio: 'inherit' })
    renameSync(join(pending, 'node_modules'), modules)
  }
  for (const name of Object.keys(pins.dependencies)) {
    const source = join(modules, name)
    const target = join(root, 'node_modules', name)
    for (const part of readdirSync(source)) {
      if (['node_modules', 'script', 'scripts', 'test', 'tests', 'docs', '.github', 'bin'].includes(part))
        continue
      // The published binding also includes TypeScript sources and a README.
      if (name === 'onnxruntime-node' && (part === 'lib' || part === 'README.md'))
        continue
      cpSync(join(source, part), join(target, part), { recursive: true })
    }
  }
  const native = 'onnxruntime-node/bin/napi-v6/win32/x64'
  const target = join(root, 'node_modules', native)
  mkdirSync(target, { recursive: true })
  for (const file of ['onnxruntime_binding.node', 'onnxruntime.dll'])
    copyFileSync(join(modules, native, file), join(target, file))
  // Verify the complete sorted dependency inventory before loading native code.
  if (hash(JSON.stringify(inventory(root))) !== 'ae36aebb4e3cf0491858e241346e99e57effe26b925292ef06e835f2b7d82d53')
    throw new Error('Unexpected CPU runtime dependencies')
}

async function stage(cache) {
  if (process.platform !== 'win32' || process.arch !== 'x64' || hash(readFileSync(process.execPath)) !== '1c63f1417e2e26d83ca9a9ec1d548524ab1305bc7209d90ebca56257ff0d84ed')
    throw new Error('Use the official Windows x64 Node 26.12.1 build')
  mkdirSync(cache, { recursive: true })
  const root = mkdtempSync(join(cache, 'runtime-'))
  dependencies(cache, root)
  copyFileSync(process.execPath, join(root, 'node.exe'))
  const inputs = join(cache, 'e5-614241f6-inputs')
  if (existsSync(inputs)) {
    await stageInputs('--verify', inputs)
  }
  else {
    const pending = join(mkdtempSync(join(cache, 'download-')), 'inputs')
    await stageInputs('--download', pending)
    renameSync(pending, inputs)
  }
  const runtime = 'node_modules/onnxruntime-node'
  const cached = join(cache, 'e5-71194d3c.ort')
  const reuse = existsSync(cached)
  if (reuse && !lstatSync(cached).isFile())
    throw new Error('Invalid cached memory model')
  execFileSync(process.execPath, [
    join(engine, 'scripts/prepare-assets.mjs'),
    reuse ? cached : join(inputs, 'model.safetensors'),
    join(inputs, 'tokenizer.json'),
    join(root, runtime),
    join(root, 'assets'),
  ], { stdio: 'inherit' })
  // The converter checks the approved output hash on both paths.
  if (!reuse) {
    const pending = join(mkdtempSync(join(cache, 'export-')), 'model.ort')
    copyFileSync(join(root, 'assets', 'e5-small.ort'), pending, constants.COPYFILE_EXCL)
    renameSync(pending, cached)
  }
  const notices = join(root, 'notices')
  mkdirSync(notices)
  copyFileSync(join(import.meta.dirname, 'memory-attribution.txt'), join(notices, 'attribution.txt'))
  for (const [name, [url, expected]] of Object.entries(pins.notices)) {
    const file = join(cache, name)
    if (!existsSync(file)) {
      const response = await fetch(url, { signal: AbortSignal.timeout(30000) })
      if (!response.ok)
        throw new Error('Notice unavailable')
      const bytes = await response.bytes()
      if (hash(bytes) !== expected)
        throw new Error('Notice changed')
      writeFileSync(file, bytes, { flag: 'wx' })
    }
    const bytes = readFileSync(file)
    if (hash(bytes) !== expected)
      throw new Error('Invalid cached notice')
    writeFileSync(join(notices, name), bytes)
  }
  copyFileSync(join(engine, 'package.json'), join(root, 'package.json'))
  const sources = execFileSync('git', ['ls-files', '-z', '--', 'src'], { cwd: engine, encoding: 'utf8' }).split('\0').filter(Boolean)
  if (!sources.includes('src/worker.ts') || !sources.includes('src/host.mjs'))
    throw new Error('Missing local memory worker sources')
  for (const file of sources) {
    if (!/^src\/[\w./-]+\.(?:ts|mjs|mts)$/u.test(file) || !lstatSync(join(engine, file)).isFile())
      throw new Error('Unexpected worker source')
    cpSync(join(engine, file), join(root, file))
  }
  for (const file of ['memory-service.mjs', 'local-memory.mjs'])
    copyFileSync(join(app, 'resources', file), join(root, file))
  const manifest = JSON.stringify({
    version: 'local-memory/1',
    node: 'node.exe',
    entry: 'src/host.mjs',
    model: 'assets/e5-small.ort',
    tokenizer: 'assets/e5-small.utok',
    runtime,
    files: inventory(root),
  })
  writeFileSync(join(root, 'manifest.json'), manifest)
  const digest = hash(manifest)
  await verifyMemoryRelease(root, digest)
  return { root, digest }
}

const hookPath = 'uiohook-napi/prebuilds/win32-x64/uiohook-napi.node'
const hookHash = 'ee68f046628d2e4406d8aa85c6489ad06578b64a0e19ed64822bd22e7c473b85'

function checkBinary(file, expected) {
  if (!existsSync(file) || hash(readFileSync(file)) !== expected)
    throw new Error(`Missing or unexpected ${file}. Use a clean pnpm install --frozen-lockfile --config.side-effects-cache=false before packaging.`)
}

const [mode, directory] = process.argv.slice(2)
if (!['stage', 'private', 'demo'].includes(mode) || !directory)
  throw new Error('Expected stage, private or demo and a build cache directory')
if (mode !== 'stage') {
  // A stale pnpm side-effects entry can leave the patched dependency empty.
  checkBinary(join(app, 'node_modules', hookPath), hookHash)
  checkBinary(join(app, 'node_modules/uiohook-napi/dist/index.js'), 'b927f8baf1180d79592900cd3a5eb5bd8ce2c2b0dcfe8a7da58fd37891d64b6c')
}
const { root, digest } = await stage(resolve(directory))
process.stdout.write(`${JSON.stringify({ root, digest })}\n`)
if (mode !== 'stage') {
  // Electron resolves and verifies its platform download on first import.
  const { default: electron } = await import('electron')
  const output = join(root, '..', `installer-${digest}`)
  const env = { ...process.env, AIRI_MEMORY_BUNDLE: root, MAIN_VITE_MEMORY_SHA256: digest }
  const run = args => execFileSync(process.execPath, args, { cwd: app, env, stdio: 'inherit' })
  run(['node_modules/electron-vite/bin/electron-vite.js', 'build'])
  run(['node_modules/electron-builder/cli.js', '--win', 'nsis', '--x64', '--publish', 'never', `--config.directories.output=${output}`, `--config.electronDist=${dirname(electron)}`, '--config.win.signAndEditExecutable=false'])
  // electron-builder defers the unpacked elevation helper until the NSIS archive is complete.
  const resources = join(output, 'win-unpacked/resources')
  checkBinary(join(resources, 'app.asar.unpacked/node_modules', hookPath), hookHash)
  checkBinary(join(resources, 'elevate.exe'), '9b1fbf0c11c520ae714af8aa9af12cfd48503eedecd7398d8992ee94d1b4dc37')
  await verifyMemoryRelease(join(resources, 'memory-runtime'), digest)
}
if (mode === 'demo')
  execFileSync(process.execPath, [join(import.meta.dirname, 'memory-demo.mjs')], { stdio: 'inherit' })
