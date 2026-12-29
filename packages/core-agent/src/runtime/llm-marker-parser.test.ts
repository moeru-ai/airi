import { describe, expect, it } from 'vitest'

import { useLlmmarkerParser } from './llm-marker-parser'

/**
 * @example
 * const parser = useLlmmarkerParser({ onLiteral, onSpecial })
 */
describe('useLlmmarkerParser', () => {
  /**
   * @example
   * Plain model text is emitted as literal output.
   */
  it('parses pure literals', async () => {
    const collectedLiterals: string[] = []
    const parser = useLlmmarkerParser({
      onLiteral: (literal) => {
        collectedLiterals.push(literal)
      },
    })

    await parser.consume('Hello, world!')
    await parser.end()

    expect(collectedLiterals.join('')).toBe('Hello, world!')
  })

  /**
   * @example
   * `<|...|>` markers are emitted as special output.
   */
  it('parses special markers separately from literals', async () => {
    const collectedLiterals: string[] = []
    const collectedSpecials: string[] = []
    const parser = useLlmmarkerParser({
      onLiteral: (literal) => {
        collectedLiterals.push(literal)
      },
      onSpecial: (special) => {
        collectedSpecials.push(special)
      },
    })

    await parser.consume('Hello <|ACT|> world')
    await parser.end()

    expect(collectedLiterals.join('')).toBe('Hello  world')
    expect(collectedSpecials).toEqual(['<|ACT|>'])
  })

  /**
   * @example
   * Unfinished markers are withheld instead of leaking into literal text.
   */
  it('does not include unfinished special markers', async () => {
    const collectedLiterals: string[] = []
    const collectedSpecials: string[] = []
    const parser = useLlmmarkerParser({
      onLiteral: (literal) => {
        collectedLiterals.push(literal)
      },
      onSpecial: (special) => {
        collectedSpecials.push(special)
      },
    })

    await parser.consume('<|unfinished')
    await parser.end()

    expect(collectedLiterals).toEqual([])
    expect(collectedSpecials).toEqual([])
  })

  // A flush emits the held text and waits for its handler. Parsing continues after it.
  it('emits the held-back end of the text on flush, and keeps parsing after it', async () => {
    const collectedLiterals: string[] = []
    const parser = useLlmmarkerParser({
      onLiteral: (literal) => {
        collectedLiterals.push(literal)
      },
    })

    await parser.consume('查曼谷和上海未来三天的天气。')
    await parser.flush()
    expect(collectedLiterals.join('')).toBe('查曼谷和上海未来三天的天气。')

    await parser.consume('第 1/3 步完成。')
    await parser.end()
    expect(collectedLiterals.join('')).toBe('查曼谷和上海未来三天的天气。第 1/3 步完成。')
  })
  // A search reply through OpenRouter came back as `<|ACT {...}|SK hynix…`, and the whole reply was lost.
  describe('a marker that the model did not close', () => {
    async function parse(chunks: string[]) {
      const literals: string[] = []
      const specials: string[] = []
      const parser = useLlmmarkerParser({
        onLiteral: literal => void literals.push(literal),
        onSpecial: special => void specials.push(special),
      })
      for (const chunk of chunks)
        await parser.consume(chunk)
      await parser.end()
      return { text: literals.join(''), specials }
    }

    it('ends the marker where its JSON ends when `>` is missing, and keeps the reply', async () => {
      const result = await parse(['<|ACT {"emotion":"curious"}|SK hynix（SK海力士）是一家**韩国半导体公司**。', '\n\n可以简单理解成内存公司。'])

      expect(result.specials).toEqual(['<|ACT {"emotion":"curious"}|>'])
      expect(result.text).toBe('SK hynix（SK海力士）是一家**韩国半导体公司**。\n\n可以简单理解成内存公司。')
    })

    it('ends the marker where its JSON ends when the whole `|>` is missing', async () => {
      const result = await parse(['<|ACT {"emotion":"happy"} Hello there'])

      expect(result.specials).toEqual(['<|ACT {"emotion":"happy"}|>'])
      expect(result.text).toBe(' Hello there')
    })

    it('waits for `>` when a chunk ends after `|`, and reads braces inside strings as text', async () => {
      const result = await parse(['<|ACT {"motion":"a}b"}|', '> Hi'])

      expect(result.specials).toEqual(['<|ACT {"motion":"a}b"}|>'])
      expect(result.text).toBe(' Hi')
    })

    it('keeps a marker that ends with the reply', async () => {
      const result = await parse(['Done. <|ACT {"emotion":"happy"}'])

      expect(result.specials).toEqual(['<|ACT {"emotion":"happy"}|>'])
      expect(result.text).toBe('Done. ')
    })

    it('still parses closed markers and markers without JSON as before', async () => {
      const result = await parse(['<|ACT {"emotion":"happy"}|> Hi <|DELAY 1|> there'])

      expect(result.specials).toEqual(['<|ACT {"emotion":"happy"}|>', '<|DELAY 1|>'])
      expect(result.text).toBe(' Hi  there')
    })
  })
})
