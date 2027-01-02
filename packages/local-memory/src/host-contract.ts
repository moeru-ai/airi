import type { Recall, Route } from './contracts'
import type { Assets } from './embedding'
import type { FormationAdmission, FormationScope } from './formation-contract'
import type { FormationReconcile } from './formation-reconcile'
import type { ManagementRequest } from './management-contract'

export interface Installation {
  mode: 'application' | 'development'
  catalogRoot: string
  nodeExecutable: string
  assets: Assets
}

export interface Selection {
  scope: FormationScope
  enabled: boolean
  formation: boolean
  recall: boolean
  disclosure: boolean
  epoch: number
}

export interface Delivery {
  route: Route
  window: number
  outputReserve: number
  turn: string
  request: string
  attempt: string
  body: string
  query: string
  context: NonNullable<Recall['v5']>['context']
  observedAt: number
  mode: 'automatic' | 'deliberate'
  deadline: number
}

/** Implement only in the trusted host. Recheck the selected transport at dispatch. */
export interface HostAuthority {
  selection: () => Selection
  committed: (scope: FormationScope, turn: string) => FormationAdmission | undefined
  confirm: (request: ManagementRequest | FormationReconcile) => boolean
  permits: (route: Route) => boolean
  delivery: () => Delivery | undefined
  count: (route: Route, body: string, deadline: number) => number | undefined
  dispatch: (route: Route, body: string) => void
}
