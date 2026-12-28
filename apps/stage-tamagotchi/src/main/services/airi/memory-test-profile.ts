import type { FormationAdmission } from '@proj-airi/stage-shared/formation-contract-v1'

import type { I18n } from '../../libs/i18n'
import type { MemoryHost } from './memory-host'

import process from 'node:process'

import { createHash } from 'node:crypto'
import { join } from 'node:path'

import { formationScope } from '@proj-airi/stage-shared/formation-contract-v1'
import { app, dialog } from 'electron'
import { parse } from 'valibot'

import { ConversationJournal, localChatProvider } from './memory-conversation'
import { memoryPartition } from './memory-process'

/** A disposable launch can pin one offline profile before renderer startup. */
export async function bindTestProfile(host: MemoryHost, digest: string, i18n: I18n) {
  const data = app.getPath('userData')
  if (!process.env.APP_USER_DATA_PATH || process.env.APP_USER_DATA_PATH !== data || !/^[a-f0-9]{64}$/u.test(digest))
    return
  const root = app.isPackaged ? join(process.resourcesPath, 'memory-runtime') : process.env.AIRI_MEMORY_TEST_ROOT
  if (!root)
    return
  const service = app.isPackaged
    ? join(process.resourcesPath, 'memory-host', 'memory-service.mjs')
    : join(app.getAppPath(), 'resources', 'memory-service.mjs')
  const selected = process.env.AIRI_MEMORY_TEST_SCOPE
  const scope = selected ? parse(formationScope, JSON.parse(selected)) : { user: 'sample-owner', character: 'sample-card', session: 'sample-conversation' }
  if (selected && scope.user !== 'profile')
    return
  const adapter = process.env.AIRI_MEMORY_TEST_GEMINI_ADAPTER
  if (adapter !== undefined && !selected)
    return
  const send = selected ? localChatProvider(Number(process.env.AIRI_MEMORY_TEST_PORT), adapter) : undefined
  const id = adapter ? 'gemini' : selected ? 'conversation' : 'sample'
  const profile = join(data, adapter ? 'gemini-test-profile' : selected ? 'conversation-test-profile' : 'memory-test-profile')
  const { partition, settings } = memoryPartition({ root, digest, service, profile, port: selected ? Number(process.env.AIRI_MEMORY_TEST_PORT) : undefined }, scope, id, async (action) => {
    const reference = ({ item, expectedRevision }: { item: string, expectedRevision: number }) =>
      i18n.t('settings.pages.modules.memory-long-term.local.reference', { item, revision: expectedRevision })
    let detail: string
    if (!('type' in action)) {
      detail = action.enabled
        ? [
            i18n.t(adapter ? 'settings.pages.modules.memory-long-term.local.gemini' : selected ? 'settings.pages.modules.memory-long-term.local.conversation' : 'settings.pages.modules.memory-long-term.local.sample'),
            i18n.t(action.formation ? 'settings.pages.modules.memory-long-term.local.learning-on' : 'settings.pages.modules.memory-long-term.local.learning-off'),
            action.recall && !action.formation
              ? i18n.t('settings.pages.modules.memory-long-term.management.recall-paused')
              : i18n.t(action.recall ? 'settings.pages.modules.memory-long-term.management.recall-on' : 'settings.pages.modules.memory-long-term.management.recall-off'),
            i18n.t(adapter ? 'settings.pages.modules.memory-long-term.local.gemini-provider' : selected ? 'settings.pages.modules.memory-long-term.local.local-provider' : 'settings.pages.modules.memory-long-term.local.no-delivery'),
          ].join('\n')
        : i18n.t('settings.pages.modules.memory-long-term.local.withdraw')
    }
    else if (action.type === 'correct') {
      detail = [i18n.t('settings.pages.modules.memory-long-term.management.correction-scope'), reference(action), action.text].join('\n')
    }
    else if (action.type === 'forget') {
      detail = [i18n.t('settings.pages.modules.memory-long-term.management.confirm-title', action.selection.length), i18n.t('settings.pages.modules.memory-long-term.management.confirm-scope'), ...action.selection.map(reference)].join('\n')
    }
    else {
      return false
    }
    const result = await dialog.showMessageBox({
      type: 'question',
      message: i18n.t('settings.pages.modules.memory-long-term.local.confirm'),
      detail,
      buttons: [i18n.t('settings.pages.modules.memory-long-term.management.cancel'), i18n.t('settings.pages.modules.memory-long-term.local.apply')],
      defaultId: 0,
      cancelId: 0,
    })
    return result.response === 1
  })
  if (send) {
    const prior = await settings.read()
    if (prior && (prior.scope.session !== scope.session || prior.scope.character !== scope.character || prior.scope.user !== scope.user))
      return
    partition.conversation = {
      journal: new ConversationJournal(scope, join(profile, 'receipts')),
      send,
    }
    await host.bind(partition, prior?.withdrawalPending)
    return
  }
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
