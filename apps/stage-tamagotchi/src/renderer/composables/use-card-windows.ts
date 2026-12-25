import type { CardWindows } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'
import type { CardViewState } from '@proj-airi/stage-ui/libs/cards/view-state'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { cardPlaceKey } from '@proj-airi/stage-ui/libs/bubble-cards/card-ledger'
import { createSharedComposable } from '@vueuse/core'
import { onScopeDispose, shallowReactive } from 'vue'

import { electronCardWindowsChanged, electronCardWindowsClose, electronCardWindowsConnect, electronCardWindowsOpen, electronCardWindowsPrepare } from '../../shared/eventa'

/** The card windows of the desktop app, for the chat views of this window. */
export const useCardWindows = createSharedComposable((): CardWindows => {
  const out = shallowReactive(new Set<string>())
  const views = new Map<string, CardViewState>()
  const connect = useElectronEventaInvoke(electronCardWindowsConnect)
  const prepare = useElectronEventaInvoke(electronCardWindowsPrepare)
  const open = useElectronEventaInvoke(electronCardWindowsOpen)
  const close = useElectronEventaInvoke(electronCardWindowsClose)

  onScopeDispose(useElectronEventaContext().value.on(electronCardWindowsChanged, ({ body: cards }) => {
    if (!cards)
      return
    for (const { key, view: next } of cards) {
      // The chat can hold the map of the view already, so its values change in place.
      const view = views.get(key) ?? new Map()
      view.clear()
      Object.entries(next).forEach(([name, value]) => view.set(name, value))
      views.set(key, view)
      out.add(key)
    }
    out.forEach(key => cards.some(card => card.key === key) || out.delete(key))
  }))
  const warn = (error: unknown) => console.warn('[card-windows]', errorMessageFrom(error))
  connect().catch(warn)

  return {
    out,
    views,
    prepare: () => void prepare().catch(warn),
    open: (home, { width, height }, view) => {
      const key = cardPlaceKey(home)
      views.set(key, view)
      return open({ key, home, size: { width, height }, view: Object.fromEntries(view) })
    },
    close: home => void close({ key: cardPlaceKey(home) }).catch(warn),
  }
})
