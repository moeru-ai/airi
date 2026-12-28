import type { FormationAdmission } from '@proj-airi/stage-shared/formation-contract-v1'

import type { MemoryHost } from './memory-host'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { app, dialog } from 'electron'

import { memoryPartition } from './memory-process'

/** Only the isolated memory-test build can bind this fixed, non-conversational dataset. */
export async function bindTestProfile(host: MemoryHost, digest: string) {
  const data = app.getPath('userData')
  if (!process.env.APP_USER_DATA_PATH || process.env.APP_USER_DATA_PATH !== data || !/^[a-f0-9]{64}$/u.test(digest))
    return
  const root = app.isPackaged ? join(process.resourcesPath, 'memory-runtime') : process.env.AIRI_MEMORY_TEST_ROOT
  if (!root)
    return
  const service = app.isPackaged
    ? join(process.resourcesPath, 'memory-host', 'memory-service.mjs')
    : join(app.getAppPath(), 'resources', 'memory-service.mjs')
  const profile = join(data, 'memory-test-profile')
  const scope = { user: 'sample-owner', character: 'sample-card', session: 'sample-conversation' }
  const { partition, settings } = memoryPartition({ root, digest, service, profile }, scope, 'sample', async (action) => {
    const result = await dialog.showMessageBox({
      type: 'question',
      message: 'Apply this change to the isolated sample catalog?',
      detail: 'enabled' in action && !action.enabled
        ? 'Turning off local memory permanently removes memories formed in this sample conversation.'
        : JSON.stringify(action),
      buttons: ['Cancel', 'Apply'],
      defaultId: 0,
      cancelId: 0,
    })
    return result.response === 1
  })
  const examples = [
    'I prefer mint tea.',
    'My goal is to paint a landscape each week.',
    'For my studio, I prefer natural light.',
    'I visited the coastal gardens.',
  ]
  const admissions = examples.map((content, index): FormationAdmission => {
    const turn = `sample-turn-${index}`
    const at = 1700000000000 + index * 60000
    return {
      content,
      event: {
        scope,
        consentEpoch: 1,
        authorizationEpoch: 1,
        version: 'airi-formation/1',
        operation: `sample-${index}`,
        turn,
        completion: 'committed',
        mode: 'durable',
        classification: 'ordinary',
        intent: 'observe',
        userMessage: { id: turn, revision: 1, at, contentRef: turn, sha256: createHash('sha256').update(content).digest('hex') },
        assistantMessage: { id: `reply-${index}`, revision: 1, at: at + 100 },
      },
    }
  })
  const original = partition.open
  const prior = await settings.read()
  let offered = !!prior
  partition.open = (policy, signal) => {
    const owner = original(policy, signal)
    const start = owner.start.bind(owner)
    owner.start = async () => {
      await start()
      if (!offered && policy.formation && !signal.aborted) {
        offered = true
        for (const admission of admissions) {
          if (signal.aborted)
            break
          await owner.ingest?.(admission)
        }
      }
    }
    return owner
  }
  await host.bind(partition, prior?.withdrawalPending)
}
