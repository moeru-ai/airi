import type { HostApprovalChannel } from '../libs/host-approvals'

import { useElectronEventaContext, useElectronEventaInvoke } from '@proj-airi/electron-vueuse'

import { hostApprovalDecide, hostApprovalList, hostApprovalPresented, hostApprovalReveal, hostApprovalSettled } from '../../shared/eventa/terminal-approval'

/** The host approvals of Main, as this window hears and answers them over Eventa. */
export function useHostApprovalChannel(): HostApprovalChannel {
  const context = useElectronEventaContext()
  return {
    list: useElectronEventaInvoke(hostApprovalList),
    decide: useElectronEventaInvoke(hostApprovalDecide),
    subscribe(handlers) {
      const stops = [
        context.value.on(hostApprovalPresented, ({ body }) => body && handlers.presented(body)),
        context.value.on(hostApprovalSettled, ({ body }) => body && handlers.settled(body.actionId, body.outcome)),
        context.value.on(hostApprovalReveal, ({ body }) => body && handlers.reveal(body.actionId)),
      ]
      return () => stops.forEach(stop => stop())
    },
  }
}
