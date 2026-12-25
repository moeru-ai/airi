import type { CardWindows } from '@proj-airi/stage-ui/libs/bubble-cards/card-windows'

import { errorMessageFrom } from '@moeru/std'
import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'
import { cardPlaceKey } from '@proj-airi/stage-ui/libs/bubble-cards/card-ledger'
import { createSharedComposable } from '@vueuse/core'
import { onScopeDispose, shallowReactive } from 'vue'

import { electronCardWindowsChanged, electronCardWindowsClose, electronCardWindowsConnect, electronCardWindowsOpen, electronCardWindowsPrepare } from '../../shared/eventa'

/** The card windows of the desktop app, for the chat views of this window. */
export const useCardWindows = createSharedComposable((): CardWindows => {
  const out = shallowReactive(new Set<string>())
  const connect = useElectronEventaInvoke(electronCardWindowsConnect)
  const prepare = useElectronEventaInvoke(electronCardWindowsPrepare)
  const open = useElectronEventaInvoke(electronCardWindowsOpen)
  const close = useElectronEventaInvoke(electronCardWindowsClose)

  onScopeDispose(useElectronEventaContext().value.on(electronCardWindowsChanged, ({ body: keys }) => {
    if (!keys)
      return
    out.forEach(key => keys.includes(key) || out.delete(key))
    keys.forEach(key => out.add(key))
  }))
  const warn = (error: unknown) => console.warn('[card-windows]', errorMessageFrom(error))
  connect().catch(warn)

  return {
    out,
    prepare: () => void prepare().catch(warn),
    open: (home, { width, height }) => open({ key: cardPlaceKey(home), home, size: { width, height } }),
    close: home => void close({ key: cardPlaceKey(home) }).catch(warn),
  }
})
