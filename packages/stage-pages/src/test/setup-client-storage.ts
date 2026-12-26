import { resetClientStorageMemoryForTesting } from '@proj-airi/stage-shared/storage'
import { beforeEach } from 'vitest'

// Each test starts with the settings of a new profile. The pages keep their state in the profile, not in `localStorage`.
beforeEach(() => {
  resetClientStorageMemoryForTesting()
})
