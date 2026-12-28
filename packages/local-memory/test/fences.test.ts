import { setTimeout as delay } from 'node:timers/promises'

import { expect, it } from 'vitest'

import { context, fact, scope, slot } from './fixtures'

it('revokes old evidence when trusted deletion interrupts an active recall', async () => {
  const memory = slot({ faults: true })
  try {
    await memory.write(scope, fact('instrument', 'Fictional quartz instrumentation.'))
    const result = await memory.recall(context(), { query: 'quartz instrumentation' })
    expect(result.status).toBe('attachable')
    const inactive = memory.recall(context(), { query: 'quartz instrumentation' }, undefined, 'hydrate-hold')
    const deletion = memory.forget(scope, 'instrument')
    expect((await inactive).status).toBe('restricted')
    if (result.status === 'attachable')
      expect(memory.authorize(result.authority)).toBe('restricted')
    await deletion
    expect((await memory.recall(context(), { query: 'quartz instrumentation' })).status).toBe('no-relevant-evidence')
  }
  finally {
    await memory.stop()
  }
})

it('rejects result delivery after a deliberately paused caller resumes', async () => {
  const memory = slot({ faults: true })
  try {
    await memory.write(scope, fact('instrument', 'Fictional quartz instrumentation.'))
    const started = performance.now()
    const pending = memory.recall(context(), { query: 'quartz instrumentation' }, undefined, 'serialize-hold')
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 190)
    expect(performance.now() - started).toBeGreaterThan(150)
    expect((await pending).status).toBe('deadline')
    await delay(350)
    await memory.start()
    expect((await memory.recall(context(), { query: 'quartz instrumentation' })).status).toBe('attachable')
  }
  finally {
    await memory.stop()
  }
})
