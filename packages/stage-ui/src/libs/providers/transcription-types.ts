import type { TranscriptionResult } from '@xsai/audio'

import type { AIRIStreamTranscriptionResult } from './stream-transcription'

/** Hearing retains provider metadata while exposing generated or incremental transcript output. */
export type HearingTranscriptionResult
  = (TranscriptionResult & { mode: 'generate' })
    | (AIRIStreamTranscriptionResult & { mode: 'stream' })
