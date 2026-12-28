import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { lstat, readdir, readFile, realpath } from 'node:fs/promises'
import { isAbsolute, join, resolve } from 'node:path'

async function digest(path: string) {
  const hash = createHash('sha256')
  for await (const chunk of createReadStream(path))
    hash.update(chunk)
  return hash.digest('hex')
}

/** The digest comes from the trusted build, never from a file next to the runtime. */
export async function verifyMemoryRelease(root: string, trusted: string) {
  if (!isAbsolute(root) || !/^[a-f0-9]{64}$/u.test(trusted) || await realpath(root) !== resolve(root))
    throw new Error('Invalid memory runtime location')

  const path = join(root, 'manifest.json')
  const stat = await lstat(path)
  if (!stat.isFile() || stat.size > 1024 * 1024)
    throw new Error('Invalid runtime manifest')
  const contents = await readFile(path)
  if (createHash('sha256').update(contents).digest('hex') !== trusted)
    throw new Error('Unrecognized memory release')

  const manifest = JSON.parse(contents.toString('utf8'))
  const files = new Map(Object.entries(manifest.files))
  if (manifest.version !== 'local-memory/1' || manifest.node !== 'node.exe'
    || manifest.entry !== 'src/host.mjs' || manifest.model !== 'assets/e5-small.ort'
    || manifest.tokenizer !== 'assets/e5-small.utok' || manifest.runtime !== 'node_modules/onnxruntime-node'
    || [manifest.node, manifest.entry, manifest.model, manifest.tokenizer, 'node_modules/onnxruntime-node/package.json'].some(file => !files.has(file))) {
    throw new Error('Incomplete runtime manifest')
  }

  async function inspect(directory: string, prefix: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const name = prefix + entry.name
      const file = join(directory, entry.name)
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        await inspect(file, `${name}/`)
        continue
      }
      if (!entry.isFile() || entry.isSymbolicLink())
        throw new Error('Invalid memory release entry')
      if (name === 'manifest.json')
        continue
      if (!files.has(name) || files.get(name) !== await digest(file))
        throw new Error('Memory runtime integrity failure')
      files.delete(name)
    }
  }
  await inspect(root, '')
  if (files.size)
    throw new Error('Missing memory runtime file')
  return { root, executable: join(root, manifest.node), entry: join(root, manifest.entry) }
}
