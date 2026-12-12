import type { InferOutput } from 'valibot'

import { randomBytes } from 'node:crypto'

import { errorMessageFrom } from '@moeru/std'

import { stepIds } from './contracts'

type Step = InferOutput<typeof import('./contracts').stepSchema>
type Snapshot = InferOutput<typeof import('./contracts').snapshotSchema>

/** Host operations are the external boundary. The controller owns queue state and browser confirmation. */
export interface LaunchRuntime {
  start: (id: Step['id'], detail: (key: string) => void) => Promise<void>
  check: (id: Step['id']) => Promise<boolean>
}

/**
 * Owns one queue per process. Duplicate starts join the same run. Retries recheck the complete chain.
 * Ready means the probes passed and stage-web confirmed this run's session. Process restarts forget that confirmation.
 * A periodic probe failure invalidates the dependent suffix and requires another explicit start.
 */
export class Launcher {
  private steps: Step[] = stepIds.map(id => ({ id, status: 'queued', detail: 'waiting' }))
  private log: string[] = []
  private run: Promise<void> | undefined
  private session = randomBytes(24).toString('hex')
  private browserWait: (() => void) | undefined
  private browserResult: 'waiting' | 'ready' | 'error' = 'waiting'
  private browserError: string | undefined
  private bridgeUrl: string | undefined
  private checked = 0

  constructor(private readonly runtime: LaunchRuntime) {}

  /** Returns a copy of the latest observations. It never substitutes cached readiness for a failed probe. */
  snapshot(): Snapshot {
    return {
      running: !!this.run,
      ready: !this.run && this.steps.every(step => step.status === 'ready'),
      steps: this.steps.map(step => ({ ...step })),
      log: [...this.log],
      session: this.session,
      bridgeUrl: this.bridgeUrl,
      webUrl: 'http://127.0.0.1:5173/',
      checked: this.checked,
    }
  }

  /** Starts a run without blocking the HTTP response. Calling it during a run returns that same promise. */
  start(): Promise<void> {
    if (this.run)
      return this.run
    this.steps = stepIds.map(id => ({ id, status: 'queued', detail: 'waiting' }))
    this.session = randomBytes(24).toString('hex')
    this.log = []
    this.browserResult = 'waiting'
    this.browserError = undefined
    this.bridgeUrl = undefined
    this.run = Promise.resolve().then(() => this.execute()).finally(() => {
      this.run = undefined
    })
    return this.run
  }

  /** Accepts a result only while the matching browser step is pending. The HTTP boundary validates the session token. */
  confirmBrowser(result: InferOutput<typeof import('./contracts').bridgeResultSchema>): boolean {
    if (!this.run || !this.bridgeUrl || this.browserResult !== 'waiting')
      return false
    this.browserResult = result.ok ? 'ready' : 'error'
    this.browserError = result.ok ? undefined : result.error
    this.browserWait?.()
    return true
  }

  /** Checks the completed prefix without starting or restarting anything. */
  async refresh(): Promise<void> {
    if (this.run)
      return
    for (let index = 0; index < this.steps.length; index++) {
      const step = this.steps[index]
      if (step.status !== 'ready')
        break
      const session = this.session
      const ready = await this.runtime.check(step.id).catch(() => false)
      if (this.run || session !== this.session)
        return
      if (!ready) {
        step.status = 'error'
        step.error = 'lost-readiness'
        for (const dependent of this.steps.slice(index + 1))
          dependent.status = 'unknown'
        this.bridgeUrl = undefined
        this.append(`${step.id}: lost-readiness`)
        break
      }
    }
    this.checked++
  }

  /** Releases a pending browser wait when the owning controller shuts down. */
  dispose() {
    this.browserResult = 'error'
    this.browserError = 'controller-stopped'
    this.browserWait?.()
  }

  private append(message: string) {
    this.log.push(message)
    if (this.log.length > 200)
      this.log.shift()
  }

  private async execute() {
    for (const step of this.steps) {
      step.status = 'starting'
      step.detail = 'checking'
      this.append(`${step.id}: checking`)
      try {
        await this.runtime.start(step.id, (detail) => {
          step.detail = detail
          this.append(`${step.id}: ${detail}`)
        })
        if (step.id === 'connection') {
          this.bridgeUrl = `http://127.0.0.1:5173/?local-launcher=${this.session}`
          step.detail = 'browser'
          // A missing or crashed browser expires without confirming readiness.
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 240_000)
            this.browserWait = () => {
              clearTimeout(timer)
              resolve()
            }
          })
          this.browserWait = undefined
          if (this.browserResult !== 'ready')
            throw new Error(this.browserError ?? 'browser-timeout')
        }
        if (!await this.runtime.check(step.id))
          throw new Error('not-ready')
        step.status = 'ready'
        step.detail = 'ready'
        this.append(`${step.id}: ready`)
      }
      catch (error) {
        step.status = 'error'
        step.error = errorMessageFrom(error) ?? 'failed'
        this.bridgeUrl = undefined
        this.append(`${step.id}: failed`)
        break
      }
    }
    this.bridgeUrl = undefined
    this.checked++
  }
}
