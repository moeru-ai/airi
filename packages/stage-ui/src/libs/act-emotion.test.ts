import { describe, expect, it } from 'vitest'

import { Emotion } from '../constants/emotions'
import { extractActEmotions } from './act-emotion'

describe('extractActEmotions', () => {
  it('reads every ACT emotion token of a reply in text order', () => {
    const reply = 'Hello <|ACT {"emotion":"happy"}|> there <|ACT {"emotion":{"name":"sad","intensity":0.5}}|>.'

    expect(extractActEmotions(reply)).toEqual([
      { name: Emotion.Happy, intensity: 1 },
      { name: Emotion.Sad, intensity: 0.5 },
    ])
  })

  it('reads escaped ACT markers after normalizing their delimiters', () => {
    const reply = 'Hello <{\'|\'}ACT {"emotion":"happy"}{\'|\'}> there.'

    expect(extractActEmotions(reply)).toEqual([{ name: Emotion.Happy, intensity: 1 }])
  })
})
