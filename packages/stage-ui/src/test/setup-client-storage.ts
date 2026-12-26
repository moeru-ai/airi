import { resetClientStorageMemoryForTesting } from '@proj-airi/stage-shared/storage'
import { beforeEach } from 'vitest'

import { clearMemoryFallbackStorage } from '../database/storage'

beforeEach(() => {
  resetClientStorageMemoryForTesting()
  clearMemoryFallbackStorage()
})
