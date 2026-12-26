import { setupElectronScreenCapture } from '@proj-airi/electron-screen-capture/renderer'
import { getElectronEventaContext } from '@proj-airi/electron-vueuse'
import { SystemAudioLipSync } from '@proj-airi/model-driver-lipsync/system-audio'

/** Supplies the Electron screen capture to the shared system-audio processor. */
export function createSystemAudioLipSyncDriver() {
  const screenCapture = setupElectronScreenCapture(getElectronEventaContext())
  return new SystemAudioLipSync(() => screenCapture.selectWithSource(
    (sources) => {
      const source = sources[0]
      if (!source)
        throw new Error('No screen source available')
      return source.id
    },
    () => navigator.mediaDevices.getDisplayMedia({ video: true, audio: true }),
    { sourcesOptions: { types: ['screen'] } },
  ))
}
