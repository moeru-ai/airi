import type { CardWindows } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import type { CardViewState } from '@proj-airi/stage-ui/libs/cards/view-state'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { cardPlaceKey } from '@proj-airi/stage-ui/libs/bubble-cards/card-ledger'
import { createSharedComposable } from '@vueuse/core'
import { onScopeDispose, shallowReactive } from 'vue'

import { electronCardWindowsChanged, electronCardWindowsClose, electronCardWindowsConnect, electronCardWindowsKeepView, electronCardWindowsOpen, electronCardWindowsPrepare } from '../../shared/eventa'

/** The card windows of the desktop app, for the chat views of this window. */
export const useCardWindows = createSharedComposable((): CardWindows => {
  const out = shallowReactive(new Set<string>())
  const views = shallowReactive(new Map<string, CardViewState>())
  const connect = useElectronEventaInvoke(electronCardWindowsConnect)
  const prepare = useElectronEventaInvoke(electronCardWindowsPrepare)
  const open = useElectronEventaInvoke(electronCardWindowsOpen)
  const close = useElectronEventaInvoke(electronCardWindowsClose)
  const keepView = useElectronEventaInvoke(electronCardWindowsKeepView)

  onScopeDispose(useElectronEventaContext().value.on(electronCardWindowsChanged, ({ body: cards }) => {
    if (!cards)
      return
    Object.entries(cards.views).forEach(([key, view]) => views.set(key, shallowReactive(new Map(Object.entries(view)))))
    cards.out.forEach(key => out.add(key))
    out.forEach(key => cards.out.includes(key) || out.delete(key))
  }))
  const warn = (error: unknown) => console.warn('[card-windows]', errorMessageFrom(error))
  connect().catch(warn)

  return {
    out,
    views,
    prepare: () => void prepare().catch(warn),
    open: (home, { width, height }, view) => open({ key: cardPlaceKey(home), home, size: { width, height }, view: Object.fromEntries(view) }),
    close: home => void close({ key: cardPlaceKey(home) }).catch(warn),
    keepView: (home, view) => void keepView({ key: cardPlaceKey(home), view: Object.fromEntries(view) }).catch(warn),
  }
})
