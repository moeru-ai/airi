import type { Eventa } from '@moeru/eventa'

import type { Operation, OperationResult, State } from './contracts'
import type { Assets } from './embedding'
import type { KeyMode } from './vault'

import { createContext, defineEventa } from '@moeru/eventa'

export interface WorkerConfig {
  directory: string
  generation: number
  keyMode: KeyMode
  assets?: Assets
  faults?: true
  diagnostics?: true
  profile?: { trace?: true }
}

interface Command {
  generation: number
  id: number
  operation: Operation
  workUntil: number
}

interface Cancel {
  generation: number
  id: number
}

export interface OwnerSample {
  memory: NodeJS.MemoryUsage
  cpu: NodeJS.CpuUsage
  heap: { used: number, total: number, physical: number, external: number }
  garbageCollection: { events: number, durationMs: number }
}

export type Notice
  = | { type: 'ready', generation: number, state: State }
    | { type: 'startup-sample', generation: number, phase: string, sample: OwnerSample }
    | { type: 'phase', generation: number, id: number, phase: string }
    | { type: 'done', generation: number, id: number, value: OperationResult, sample?: OwnerSample }
    | { type: 'failed', generation: number, id: number, reason: string }

export const initialize = defineEventa<WorkerConfig>('airi:local-memory:initialize:v1')
export const command = defineEventa<Command>('airi:local-memory:command:v1')
export const cancel = defineEventa<Cancel>('airi:local-memory:cancel:v1')
export const notice = defineEventa<Notice>('airi:local-memory:notice:v1')

interface Packet {
  protocol: 'local-memory/1'
  id: string
  body: object
}

export function packet<T extends object>(event: Eventa<T>, body: T): Packet {
  return { protocol: 'local-memory/1', id: event.id, body }
}

/** The inherited Node channel carries only declared Eventa events. It has no listening port. */
export function channel() {
  const context = createContext({ routing: { recentDeliveryLimit: 32 } })
  return {
    context,
    async receive<T extends object>(event: Eventa<T>, message: unknown): Promise<void> {
      if (typeof message !== 'object' || message === null)
        return
      const frame = message as Partial<Packet>
      if (frame.protocol === 'local-memory/1' && frame.id === event.id && typeof frame.body === 'object' && frame.body !== null)
        await context.emit(event, frame.body as T)
    },
  }
}

export function monotonicNow(): number {
  return performance.timeOrigin + performance.now()
}
