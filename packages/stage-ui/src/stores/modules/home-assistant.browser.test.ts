import { getDeviceSettingValue, seedDeviceSetting, setDeviceSettingValue } from '@proj-airi/stage-shared/storage'
import { createPinia, setActivePinia } from 'pinia'
import { describe, expect, it } from 'vitest'

import { filterExposed } from '../../libs/home-assistant/exposure'
import { useHomeAssistantStore } from './home-assistant'

const allowedKey = 'integrations/home-assistant.allowed-entities'

describe('home assistant store', () => {
  // https://github.com/moeru-ai/airi/pull/2903#discussion_r4241653854
  it('resets a stored list that is not a list of ids (PR #2903)', async () => {
    // ROOT CAUSE:
    //
    // The store read both lists from device storage unchecked. A stale build or a
    // hand edit can leave another type, which the grid and the tools both fail on.
    //
    // We now reset a list that does not parse.
    seedDeviceSetting(allowedKey, { 'light.kitchen': true })
    setActivePinia(createPinia())

    const settings = useHomeAssistantStore()

    expect(settings.allowedEntities).toEqual([])
    await expect.poll(() => getDeviceSettingValue(allowedKey)).toEqual([])
  })

  // https://github.com/moeru-ai/airi/pull/2903#discussion_r4241893400
  it('resets a list that a storage update replaces with a value that is not a list of ids (PR #2903)', async () => {
    // ROOT CAUSE:
    //
    // The startup check read storage once. External updates assign a later value
    // straight to the ref, so another window can put a different type there
    // while the store is alive, and `filterExposed` builds a Set from the list.
    //
    // We validate both lists on every assignment now.
    setActivePinia(createPinia())
    const settings = useHomeAssistantStore()
    settings.exposureMode = 'allow'

    setDeviceSettingValue(allowedKey, { 'light.kitchen': true })

    await expect.poll(() => settings.allowedEntities).toEqual([])
    expect(() => filterExposed(settings.exposure, [{ entityId: 'light.kitchen' }])).not.toThrow()
    await expect.poll(() => getDeviceSettingValue(allowedKey)).toEqual([])
  })
})
