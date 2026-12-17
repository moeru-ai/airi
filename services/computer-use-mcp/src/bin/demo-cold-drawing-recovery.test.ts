import { describe, expect, it } from 'vitest'

import { runColdRestartDemo } from './demo-cold-drawing-recovery'

describe('isolated drawing application restart', () => {
  it('rechecks bytes in a new read-only process without restoring old action authority', async () => {
    const result = await runColdRestartDemo()
    expect(result.restartScope).toBe('publisher-process')
    expect(result.after).toMatchObject({ metadataMatches: true, artifactReads: 3, exports: 0 })
    expect(result.sourceChanged.steps[2]?.state).toBe('source_changed')
    expect(result.contentChanged.steps[2]?.state).toBe('content_mismatch')
    expect(result.badCheckpoint).toMatchObject({ metadataMatches: false, artifactReads: 0, exports: 0 })
    expect(result.staleCheckpoint).toMatchObject({ metadataMatches: false, artifactReads: 0, exports: 0 })
  }, 30000)
})
