import type { ElectronMcpCallToolResult } from '../../../../shared/eventa'
import type { InventoryCheck } from '../../../../shared/eventa/dual-path'

import { createHash } from 'node:crypto'
import { readdir } from 'node:fs/promises'
import { isAbsolute, resolve } from 'node:path'

// Only the local Terminal approval path can attach a listing. Never parse model-visible JSON.
const listings = new WeakMap<ElectronMcpCallToolResult, { directory: string, digest: string }>()
export const inventoryCommand = 'Get-ChildItem -Name'

function digest(names: string[]) {
  return createHash('sha256').update(JSON.stringify(names.sort())).digest('hex')
}

export function markDirectoryListing(result: ElectronMcpCallToolResult, directory: string, stdout: string) {
  const lines = stdout.replace(/\r?\n$/, '')
  listings.set(result, { directory: resolve(directory), digest: digest(lines ? lines.split(/\r?\n/) : []) })
}

/** The Host fixes the scope before generation. Only registered paths may be read back. */
export class DirectoryInventory {
  private readonly targets: string[]
  private readonly reads = new Map<string, string>()

  constructor(directories: readonly string[]) {
    if (!directories.length || !directories.every(path => isAbsolute(path)))
      throw new Error('A directory inventory needs absolute targets')
    this.targets = directories.map(path => resolve(path))
    if (new Set(this.targets).size !== this.targets.length)
      throw new Error('Duplicate inventory target')
  }

  allows(tool: string, args?: Record<string, unknown>) {
    return tool === 'terminal_exec' && args?.command === inventoryCommand
      && typeof args.cwd === 'string' && this.targets.includes(args.cwd)
      && Object.keys(args).length === 2
  }

  observe(result: ElectronMcpCallToolResult, cwd: unknown) {
    const listing = listings.get(result)
    if (!listing || listing.directory !== cwd || !this.targets.includes(listing.directory) || result.isError)
      return
    this.reads.set(listing.directory, listing.digest)
    return createHash('sha256').update(JSON.stringify([listing.directory, listing.digest])).digest('hex')
  }

  async check(): Promise<InventoryCheck> {
    const outstanding: InventoryCheck['outstanding'] = []
    let entries = 0
    let typescript = 0
    for (const [index, directory] of this.targets.entries()) {
      const expected = this.reads.get(directory)
      if (!expected) {
        outstanding.push({ index, reason: 'unread' })
        continue
      }
      try {
        const names = await readdir(directory)
        if (names.some(name => /[\r\n]/.test(name)) || digest(names) !== expected) {
          outstanding.push({ index, reason: 'changed' })
          continue
        }
        entries += names.length
        typescript += names.filter(name => name.endsWith('.ts')).length
      }
      catch {
        outstanding.push({ index, reason: 'unavailable' })
      }
    }
    if (outstanding.length)
      return { status: 'incomplete', outstanding, remaining: outstanding.length, text: `${outstanding.length} directory(ies) have not passed verification; the inventory is not complete yet.` }
    return { status: 'verified', outstanding, text: `Checked ${this.targets.length} directories with ${entries} entries, ${typescript} of which end with .ts.` }
  }
}
