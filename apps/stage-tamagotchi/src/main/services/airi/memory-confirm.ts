import type { I18n } from '../../libs/i18n'
import type { NativePartition } from './memory-host'

import { dialog } from 'electron'

export function memoryConfirmation(i18n: I18n, profile?: 'sample' | 'conversation' | 'gemini'): NativePartition['confirm'] {
  return async (action) => {
    const reference = ({ item, expectedRevision }: { item: string, expectedRevision: number }) =>
      i18n.t('settings.pages.modules.memory-long-term.local.reference', { item, revision: expectedRevision })
    let detail: string
    if (!('type' in action)) {
      detail = action.enabled
        ? [
            i18n.t(!profile ? 'settings.pages.modules.memory-long-term.local.scope' : profile === 'gemini' ? 'settings.pages.modules.memory-long-term.local.gemini' : profile === 'conversation' ? 'settings.pages.modules.memory-long-term.local.conversation' : 'settings.pages.modules.memory-long-term.local.sample'),
            i18n.t(action.formation ? 'settings.pages.modules.memory-long-term.local.learning-on' : 'settings.pages.modules.memory-long-term.local.learning-off'),
            action.recall && !action.formation
              ? i18n.t('settings.pages.modules.memory-long-term.management.recall-paused')
              : i18n.t(action.recall ? 'settings.pages.modules.memory-long-term.management.recall-on' : 'settings.pages.modules.memory-long-term.management.recall-off'),
            i18n.t(!profile ? 'settings.pages.modules.memory-long-term.local.provider' : profile === 'gemini' ? 'settings.pages.modules.memory-long-term.local.gemini-provider' : profile === 'conversation' ? 'settings.pages.modules.memory-long-term.local.local-provider' : 'settings.pages.modules.memory-long-term.local.no-delivery'),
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
      message: i18n.t(profile ? 'settings.pages.modules.memory-long-term.local.confirm' : 'settings.pages.modules.memory-long-term.local.confirm-local'),
      detail,
      buttons: [i18n.t('settings.pages.modules.memory-long-term.management.cancel'), i18n.t('settings.pages.modules.memory-long-term.local.apply')],
      defaultId: 0,
      cancelId: 0,
    })
    return result.response === 1
  }
}
