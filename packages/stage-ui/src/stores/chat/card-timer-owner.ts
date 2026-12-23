import type { SyncedPiniaCoordination, SyncedPiniaRuntime } from 'pinia-plugin-synced'

import { syncedRoles } from '../../libs/pinia/synced-context'

/**
 * Whether the context `self` runs the cards and the timers. Each context reads the same coordination, so one context
 * runs them: the leader when it holds the speech player role, else the first holder by id, else the leader. So a Stage
 * plays the lines of the cards when one runs, in the context that plays the chat replies when it can.
 *
 * The leader is the holder of the role `leader`, which every heartbeat carries. A context that timed the leader out, for
 * example after a sleep, reads it again at the next heartbeat. While the leader changes, two contexts can hold the role
 * for a moment, and the first one by id counts.
 */
function ownsTimers({ participants }: SyncedPiniaCoordination, self: string) {
  const holds = (participant: SyncedPiniaCoordination['participants'][number]) => participant.roles.includes(syncedRoles.speechPlayer)
  const leader = participants.find(participant => participant.roles.includes(syncedRoles.leader))
  const runner = (leader && holds(leader) ? leader : undefined) ?? participants.find(holds) ?? leader
  return runner !== undefined && runner.id === self
}

/**
 * Which context runs the cards and the timers, by the coordination of the windows (see `ownsTimers`). Each context
 * keeps one owner. It holds the role `leader` while the context leads, and the role `card-timers` while the context runs
 * the timers, which the routed actions of the cards follow. It calls `start` when the timers come to this context,
 * `stop` when they leave, and `change` on each other change of the coordination while they stay.
 */
export class CardTimerOwner {
  /** Whether the coordination gives the timers to this context now. */
  owning = false
  /** Whether a context held `card-timers` in the coordination that this context read last. */
  cardsRun = false
  /** Whether another context held `card-timers` there, which means that the contexts do not agree yet. */
  othersRun = false
  /** The contexts in the coordination that this context read last. Work of a context that left gets no answer. */
  participants = new Set<string>()
  /** The actions that wait until a context holds `card-timers`. */
  private readonly waiting: Array<() => void> = []
  /** The actions that wait for the next coordination, or for the end of this owner. */
  private readonly waitingChange: Array<() => void> = []
  private releaseTimerRole: (() => void) | undefined
  private releaseLeaderRole: (() => void) | undefined
  private readonly stops: Array<() => void> = []

  constructor(private readonly synced: SyncedPiniaRuntime, private readonly events: { start: () => void, stop: () => void, change: () => void }) {
    this.claimLeader(synced.isLeader())
    this.stops.push(synced.onLeadershipChange(isLeader => this.claimLeader(isLeader)))
    this.stops.push(synced.onCoordinationChange(coordination => this.follow(coordination)))
  }

  /**
   * Resolves when a context runs the cards. The role moves between two contexts in two steps, and none holds it while a
   * leader is elected, so an action of the cards waits for the next holder.
   */
  whenCardsRun() {
    return this.owning || this.cardsRun ? Promise.resolve() : new Promise<void>(resolve => this.waiting.push(resolve))
  }

  /** Resolves at the next coordination that this context reads, or when the owner ends. */
  nextChange() {
    return new Promise<void>(resolve => this.waitingChange.push(resolve))
  }

  dispose() {
    this.waitingChange.splice(0).forEach(resolve => resolve())
    this.stops.splice(0).forEach(stop => stop())
    this.releaseTimerRole?.()
    this.releaseLeaderRole?.()
  }

  private claimLeader(isLeader: boolean) {
    if (isLeader) {
      this.releaseLeaderRole ??= this.synced.addRole(syncedRoles.leader)
      return
    }
    this.releaseLeaderRole?.()
    this.releaseLeaderRole = undefined
  }

  private follow(coordination: SyncedPiniaCoordination) {
    const self = this.synced.participantId
    this.participants = new Set(coordination.participants.map(participant => participant.id))
    this.cardsRun = coordination.participants.some(participant => participant.roles.includes(syncedRoles.cardTimers))
    this.othersRun = coordination.participants.some(participant => participant.id !== self && participant.roles.includes(syncedRoles.cardTimers))
    if (this.cardsRun)
      this.waiting.splice(0).forEach(resolve => resolve())
    const owns = ownsTimers(coordination, self)
    // The waiters read the new state of this owner, so they run after the events of this coordination.
    const changed = this.waitingChange.splice(0)
    queueMicrotask(() => changed.forEach(resolve => resolve()))
    if (owns === this.owning) {
      if (owns)
        this.events.change()
      return
    }
    this.owning = owns
    if (owns) {
      this.releaseTimerRole = this.synced.addRole(syncedRoles.cardTimers)
      this.events.start()
      return
    }
    this.releaseTimerRole?.()
    this.releaseTimerRole = undefined
    this.events.stop()
  }
}
