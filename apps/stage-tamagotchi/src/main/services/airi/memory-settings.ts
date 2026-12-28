import type { FormationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import type { LocalPolicy } from '@proj-airi/stage-shared/memory-policy'

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { formationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import { policySchema } from '@proj-airi/stage-shared/memory-policy'
import { literal, optional, parse, pipe, regex, strictObject, string } from 'valibot'

const record = strictObject({
  version: literal(1),
  scope: formationScope,
  policy: policySchema,
  withdrawalPending: optional(pipe(string(), regex(/^[\w-]{1,96}$/u))),
})

/** The trusted caller supplies a profile directory specific to one partition. */
export function memorySettings(directory: string) {
  const file = join(directory, 'policy.json')
  let last = Promise.resolve()
  return {
    async read() {
      await last
      try {
        return parse(record, JSON.parse(await readFile(file, 'utf8')))
      }
      catch {
        return undefined
      }
    },
    save(scope: FormationScope, policy: LocalPolicy, withdrawalPending?: string) {
      const snapshot = JSON.stringify(parse(record, { version: 1, scope, policy, withdrawalPending }))
      const task = last.then(async () => {
        await mkdir(directory, { recursive: true })
        const temp = join(directory, randomUUID())
        try {
          await writeFile(temp, snapshot, { flag: 'wx', flush: true, mode: 0o600 })
          await rename(temp, file)
        }
        finally {
          await unlink(temp).catch(() => {})
        }
      })
      last = task.catch(() => {})
      return task
    },
  }
}
