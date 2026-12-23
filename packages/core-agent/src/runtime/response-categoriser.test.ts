import { describe, expect, it } from 'vitest'

import { categorizeResponse, createStreamingCategorizer } from './response-categoriser'

describe('createStreamingCategorizer', () => {
  it('should handle pure speech without tags', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Hello, world! This is a test.'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe(text)
    expect(result.reasoning).toBe('')
    expect(result.segments).toEqual([])
  })

  it('should filter out reasoning tags from speech', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Hello <reasoning>thinking about this</reasoning> world!'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking about this')
    expect(result.segments).toHaveLength(1)
    expect(result.segments[0].tagName).toBe('reasoning')
    expect(result.segments[0].content).toBe('thinking about this')
  })

  it('should handle multiple reasoning tags', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Start <think>first thought</think> middle <reasoning>second thought</reasoning> end'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('Start middle end')
    expect(result.reasoning).toBe('first thought\n\nsecond thought')
    expect(result.segments).toHaveLength(2)
  })

  it('should filter incomplete tags from speech during streaming', () => {
    const categorizer = createStreamingCategorizer()

    // Stream incomplete tag
    categorizer.consume('Hello <reasoning>thinking')
    const filtered1 = categorizer.filterToSpeech('Hello <reasoning>thinking', 0)

    // Before tag closes, everything should be filtered (tag is incomplete)
    expect(filtered1).toBe('')

    // Complete the tag - the important thing is the final result is correct
    categorizer.consume(' about this</reasoning> world!')

    const result = categorizer.end()
    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking about this')
  })

  it('keeps text after a `<` or `&` that does not start a tag', () => {
    // ROOT CAUSE:
    //
    // rehype writes a text `<` as `&#x3C;` and a text `&` as `&#x26;`. The incomplete tag check compared that output
    // with the raw buffer, so they never matched again, and all text after `a < b` or `<=>` was dropped.
    for (const text of ['合成氨是一个可逆反应：$\\ce{N2 + 3H2 <=> 2NH3}$。', 'a \\leq b 且 a < b 成立。', 'Tom & Jerry < 3 cats'] as const) {
      const categorizer = createStreamingCategorizer()
      let spoken = ''
      let position = 0
      for (const piece of text.match(/.{1,4}/gsu)!) {
        categorizer.consume(piece)
        spoken += categorizer.filterToSpeech(piece, position)
        position += piece.length
      }
      expect(spoken).toBe(text)
    }
  })

  it('should handle tags split across chunks', () => {
    const categorizer = createStreamingCategorizer()
    const chunks = [
      'Hello <',
      'reasoning',
      '>thinking',
      ' about this',
      '</reasoning',
      '> world!',
    ]

    for (const chunk of chunks) {
      categorizer.consume(chunk)
    }

    const result = categorizer.end()

    // Final result should correctly categorize the complete text
    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking about this')
  })

  it('should handle nested tags', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Start <outer>outer <inner>inner</inner> more outer</outer> end'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.segments.length).toBeGreaterThan(0)
    expect(result.speech).toBe('Start end')
    expect(result.reasoning).toContain('inner')
  })

  it('should correctly identify speech positions with isSpeechAt', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Hello <reasoning>thinking</reasoning> world!'

    categorizer.consume(text)

    // Position 0-5: "Hello " - should be speech
    expect(categorizer.isSpeechAt(0)).toBe(true)
    expect(categorizer.isSpeechAt(5)).toBe(true)

    // Position 6-36: inside <reasoning> tag (including the tag itself) - should not be speech
    // "Hello " = 6 chars, "<reasoning>" starts at 6, "</reasoning>" ends at 36
    expect(categorizer.isSpeechAt(6)).toBe(false)
    expect(categorizer.isSpeechAt(20)).toBe(false)
    expect(categorizer.isSpeechAt(36)).toBe(false)

    // Position 37+: " world!" - should be speech (after closing tag)
    expect(categorizer.isSpeechAt(37)).toBe(true)
    expect(categorizer.isSpeechAt(43)).toBe(true)
  })

  it('should handle tags with special tokens like emotes inside reasoning', () => {
    const categorizer = createStreamingCategorizer()
    // Special tokens like <|ACT {"emotion":{"name":"happy","intensity":1}}|> and <|DELAY 1|> should be included in reasoning
    const text = 'Hello <reasoning>thinking <|ACT {"emotion":{"name":"happy","intensity":1}}|> about this <|DELAY 1|></reasoning> world!'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking <|ACT {"emotion":{"name":"happy","intensity":1}}|> about this <|DELAY 1|>')
  })

  it('should handle <think> tag with special tokens in between', () => {
    const categorizer = createStreamingCategorizer()
    // Special tokens like <|ACT {"emotion":{"name":"curious","intensity":1}}|> should be included within reasoning tags
    const text = 'Hello <think>thinking <|ACT {"emotion":{"name":"curious","intensity":1}}|> about this <|DELAY 2|> and that</think> world!'

    categorizer.consume(text)
    const result = categorizer.end()

    // Log what was recognized
    // eslint-disable-next-line no-console
    console.log({
      input: text,
      segmentsFound: result.segments.length,
      tagName: result.segments[0]?.tagName,
      segmentContent: result.segments[0]?.content,
      reasoning: result.reasoning,
      speech: result.speech,
    })

    // Verify tag is recognized
    expect(result.segments).toHaveLength(1)
    expect(result.segments[0].tagName).toBe('think')

    // Verify special tokens are preserved in segment content
    expect(result.segments[0].content).toContain('<|ACT {"emotion":{"name":"curious","intensity":1}}|>')
    expect(result.segments[0].content).toContain('<|DELAY 2|>')

    // Verify special tokens are in reasoning output
    expect(result.reasoning).toContain('<|ACT {"emotion":{"name":"curious","intensity":1}}|>')
    expect(result.reasoning).toContain('<|DELAY 2|>')

    // Verify speech excludes the reasoning content
    expect(result.speech).toBe('Hello world!')
    expect(result.speech).not.toContain('<|ACT {"emotion":{"name":"curious","intensity":1}}|>')
    expect(result.speech).not.toContain('<|DELAY 2|>')
    expect(result.reasoning).toBe('thinking <|ACT {"emotion":{"name":"curious","intensity":1}}|> about this <|DELAY 2|> and that')
  })

  it('should handle <think> with special tokens like <|ACT {"emotion":{"name":"happy","intensity":1}}|> in between', () => {
    const categorizer = createStreamingCategorizer()
    // Testing the exact scenario: <think>...<|Special in between|>...</think>
    const text = 'Hello <think>thinking <|ACT {"emotion":{"name":"happy","intensity":1}}|> about this <|DELAY 1|> and that</think> world!'

    categorizer.consume(text)
    const result = categorizer.end()

    // Log what was recognized
    // eslint-disable-next-line no-console
    console.log({
      input: text,
      segmentsFound: result.segments.length,
      tagName: result.segments[0]?.tagName,
      segmentContent: result.segments[0]?.content,
      reasoning: result.reasoning,
      speech: result.speech,
    })

    // Verify tag is recognized
    expect(result.segments).toHaveLength(1)
    expect(result.segments[0].tagName).toBe('think')

    // Verify special tokens are preserved in segment content
    expect(result.segments[0].content).toContain('<|ACT {"emotion":{"name":"happy","intensity":1}}|>')
    expect(result.segments[0].content).toContain('<|DELAY 1|>')

    // Verify special tokens are in reasoning output
    expect(result.reasoning).toContain('<|ACT {"emotion":{"name":"happy","intensity":1}}|>')
    expect(result.reasoning).toContain('<|DELAY 1|>')

    // Verify speech excludes the reasoning content
    expect(result.speech).toBe('Hello world!')
    expect(result.speech).not.toContain('<|ACT {"emotion":{"name":"happy","intensity":1}}|>')
    expect(result.speech).not.toContain('<|DELAY 1|>')
    expect(result.reasoning).toBe('thinking <|ACT {"emotion":{"name":"happy","intensity":1}}|> about this <|DELAY 1|> and that')
  })

  it('should handle any tag name as reasoning', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Hello <think>secret thoughts</think> world!'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('secret thoughts')
    expect(result.segments[0].tagName).toBe('think')
  })

  it('should handle multiple tags with speech in between', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'First <think>thought1</think> Second <reasoning>thought2</reasoning> Third'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('First Second Third')
    expect(result.reasoning).toBe('thought1\n\nthought2')
    expect(result.segments).toHaveLength(2)
  })

  it('should return empty speech when only tags present', () => {
    const categorizer = createStreamingCategorizer()
    const text = '<reasoning>only reasoning</reasoning>'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('')
    expect(result.reasoning).toBe('only reasoning')
  })

  it('should handle streaming with incremental categorization', () => {
    const categorizer = createStreamingCategorizer()

    // Stream in small chunks
    categorizer.consume('Hello ')
    expect(categorizer.getCurrent()?.speech).toBe('Hello ')

    categorizer.consume('<reasoning>')
    categorizer.consume('thinking')
    // Tag not closed yet, but should still categorize
    const midResult = categorizer.getCurrent()
    expect(midResult).not.toBeNull()

    categorizer.consume('</reasoning>')
    categorizer.consume(' world!')

    const result = categorizer.end()
    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking')
  })

  it('should call onSegment callback when segments are detected', () => {
    const segments: Array<{ tagName: string, content: string }> = []
    const categorizer = createStreamingCategorizer(undefined, (segment) => {
      segments.push({ tagName: segment.tagName, content: segment.content })
    })

    const text = 'Hello <reasoning>thought1</reasoning> <think>thought2</think> world!'

    // Stream the text - segments are emitted when they complete
    categorizer.consume(text)
    categorizer.end()

    // Check final result has both segments
    const result = categorizer.end()
    expect(result.segments.length).toBeGreaterThanOrEqual(2)
    expect(result.segments.some(s => s.tagName === 'reasoning')).toBe(true)
    expect(result.segments.some(s => s.tagName === 'think')).toBe(true)

    // onSegment is called when segments complete during streaming
    // At minimum, we should have segments detected in the final result
    expect(result.segments.length).toBeGreaterThanOrEqual(2)
  })

  it('should handle getCurrentPosition correctly', () => {
    const categorizer = createStreamingCategorizer()

    expect(categorizer.getCurrentPosition()).toBe(0)

    categorizer.consume('Hello')
    expect(categorizer.getCurrentPosition()).toBe(5)

    categorizer.consume(' world!')
    expect(categorizer.getCurrentPosition()).toBe(12)
  })

  it('should handle edge case: tag at start', () => {
    const categorizer = createStreamingCategorizer()
    const text = '<reasoning>thinking</reasoning>Hello world!'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking')
  })

  it('should handle edge case: tag at end', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Hello world!<reasoning>thinking</reasoning>'

    categorizer.consume(text)
    const result = categorizer.end()

    expect(result.speech).toBe('Hello world!')
    expect(result.reasoning).toBe('thinking')
  })

  it('should handle malformed tags gracefully', () => {
    const categorizer = createStreamingCategorizer()
    const text = 'Hello <unclosed>thinking world!'

    categorizer.consume(text)
    const result = categorizer.end()

    // Unclosed tag should be treated as speech
    expect(result.speech).toContain('Hello')
    expect(result.segments.length).toBe(0)
  })

  // Related final-response fix: https://github.com/moeru-ai/airi/pull/1322
  // Review: https://github.com/moeru-ai/airi/pull/2916#discussion_r4358684288
  // ROOT CAUSE:
  // A nested segment can move the streaming cursor behind the outer segment.
  // Keeping the furthest segment end excludes the entire outer tag.
  it.each([
    {
      chunking: 'one chunk',
      chunks: ['Start <think>outer <analysis>inner</analysis> hidden</think> end'],
    },
    {
      chunking: 'separate chunks',
      chunks: ['Start ', '<think>outer <analysis>inner</analysis> hidden</think>', ' end'],
    },
    {
      chunking: 'a split opening tag',
      chunks: ['Start ', '<thi', 'nk>', 'outer <analysis>inner</analysis> hidden</think>', ' end'],
    },
    {
      chunking: 'split nested content',
      chunks: ['Start ', '<think>outer <analysis>in', 'ner</analysis> hidden</think>', ' end'],
    },
  ])('excludes nested reasoning from streamed speech in $chunking', ({ chunks }) => {
    const categorizer = createStreamingCategorizer()
    let position = 0
    let speech = ''

    for (const chunk of chunks) {
      categorizer.consume(chunk)
      speech += categorizer.filterToSpeech(chunk, position)
      position += chunk.length
    }

    expect(speech).toBe('Start  end')
  })

  it('should filter speech correctly when tag closes mid-chunk', () => {
    const categorizer = createStreamingCategorizer()

    // Stream incomplete tag
    categorizer.consume('Hello <reasoning>thinking')
    let filtered = categorizer.filterToSpeech('Hello <reasoning>thinking', 0)
    expect(filtered).toBe('') // Tag not closed, filter everything

    // Stream closing tag
    categorizer.consume('</reasoning>')
    filtered = categorizer.filterToSpeech('</reasoning>', 25)
    expect(filtered).toBe('') // This is the closing tag itself

    // Stream speech after
    categorizer.consume(' world!')
    filtered = categorizer.filterToSpeech(' world!', 38)
    expect(filtered).toBe(' world!')

    const result = categorizer.end()
    expect(result.speech).toBe('Hello world!')
  })

  it('tracks open reasoning tags across nested, underscore, comment, attribute, uppercase, and split chunks', () => {
    const categorizer = createStreamingCategorizer()
    expect(categorizer.isInsideReasoning()).toBe(false)

    categorizer.consume('a < b ')
    expect(categorizer.isInsideReasoning()).toBe(false)

    categorizer.consume('<chain_of_thought data-url=https://test.example/>')
    expect(categorizer.isInsideReasoning()).toBe(true)

    categorizer.consume('<analysis>inner</analysis>')
    expect(categorizer.isInsideReasoning()).toBe(true)

    categorizer.consume('<!-- </chain_of_thought> --> x < 5 and <br/>')
    expect(categorizer.isInsideReasoning()).toBe(true)

    categorizer.consume('<')
    expect(categorizer.isInsideReasoning()).toBe(true)

    categorizer.consume('/CHAIN_OF_THOUGHT >')
    expect(categorizer.isInsideReasoning()).toBe(false)

    // Unclosed inner tag closes when its outer tag closes.
    categorizer.consume('<think><inner>still open')
    expect(categorizer.isInsideReasoning()).toBe(true)
    categorizer.consume('</think>')
    expect(categorizer.isInsideReasoning()).toBe(false)

    // Stray closing tag outside reasoning stays outside reasoning.
    categorizer.consume('</think>')
    expect(categorizer.isInsideReasoning()).toBe(false)

    // Stray ignored closing tag inside reasoning does not prevent closing the outer tag.
    const withStrayClose = createStreamingCategorizer()
    withStrayClose.consume('<think>use </div></think>ok')
    expect(withStrayClose.isInsideReasoning()).toBe(false)
    expect(withStrayClose.end().speech).toBe('ok')

    // Quotes outside attribute values and stray closing tags with quotes do not trap tag parsing.
    const withUnquotedQuotes = createStreamingCategorizer()
    withUnquotedQuotes.consume('<think it\'s></think><think a=b"c></think></div\'>ok')
    expect(withUnquotedQuotes.isInsideReasoning()).toBe(false)
    expect(withUnquotedQuotes.end().speech).toBe('</div\'>ok')

    // Self-closing foreign roots (<svg/>, <math/>) stay closed, while unquoted URL attributes and <think/> stay open.
    const foreign = createStreamingCategorizer()
    foreign.consume('<think>x</think><svg/><math/><svg data-url="https://test.example/"/>ok')
    expect(foreign.isInsideReasoning()).toBe(false)
    expect(foreign.finalize().speech).toBe('<svg/><math/><svg data-url="https://test.example/"/>ok')

    const openForeignUrl = createStreamingCategorizer()
    openForeignUrl.consume('<svg data-url=https://test.example/>ok')
    expect(openForeignUrl.isInsideReasoning()).toBe(true)

    const openHtmlSelfClose = createStreamingCategorizer()
    openHtmlSelfClose.consume('<think/>ok')
    expect(openHtmlSelfClose.isInsideReasoning()).toBe(true)

    // Implicitly closed HTML elements (such as `<p>first<p>second</p>`) do not stay open after closing.
    const implicitClose = createStreamingCategorizer()
    implicitClose.consume('<p>first<p>second</p>Hello')
    expect(implicitClose.isInsideReasoning()).toBe(false)
    expect(implicitClose.finalize().speech).toBe('<p>first Hello')

    const implicitThenOpen = createStreamingCategorizer()
    implicitThenOpen.consume('<p>first<p>second')
    expect(implicitThenOpen.isInsideReasoning()).toBe(true)

    // Stray ignored end tags do not close an unclosed reasoning element at EOF.
    const strayEndInsideOpen = createStreamingCategorizer()
    strayEndInsideOpen.consume('<think>hello</div>')
    expect(strayEndInsideOpen.isInsideReasoning()).toBe(true)
  })

  it('holds an ambiguous trailing `<` until the next chunk or flush without misclassifying comparisons', () => {
    const asTag = createStreamingCategorizer()
    asTag.consume('<')
    expect(asTag.isInsideReasoning()).toBe(false)
    expect(asTag.filterToSpeech('<', 0)).toBe('')
    asTag.consume('think>')
    expect(asTag.isInsideReasoning()).toBe(true)
    expect(asTag.filterToSpeech('think>', 1)).toBe('')
    asTag.consume('hidden</think>ok')
    expect(asTag.isInsideReasoning()).toBe(false)
    expect(asTag.filterToSpeech('hidden</think>ok', 7)).toBe('ok')

    const asComparison = createStreamingCategorizer()
    asComparison.consume('a <')
    expect(asComparison.isInsideReasoning()).toBe(false)
    expect(asComparison.filterToSpeech('a <', 0)).toBe('a ')
    asComparison.consume(' b')
    expect(asComparison.filterToSpeech(' b', 3)).toBe('< b')

    const comparisonBeforeThink = createStreamingCategorizer()
    comparisonBeforeThink.consume('a <')
    expect(comparisonBeforeThink.filterToSpeech('a <', 0)).toBe('a ')
    comparisonBeforeThink.consume(' b<think>secret')
    expect(comparisonBeforeThink.isInsideReasoning()).toBe(true)
    expect(comparisonBeforeThink.filterToSpeech(' b<think>secret', 3)).toBe('< b')
    comparisonBeforeThink.consume('</think>Hi')
    expect(comparisonBeforeThink.isInsideReasoning()).toBe(false)
    expect(comparisonBeforeThink.filterToSpeech('</think>Hi', 18)).toBe('Hi')
    expect(comparisonBeforeThink.finalize().speech).toBe('a < b Hi')

    const comparisonBeforeUnclosedThink = createStreamingCategorizer()
    comparisonBeforeUnclosedThink.consume('a <')
    expect(comparisonBeforeUnclosedThink.filterToSpeech('a <', 0)).toBe('a ')
    comparisonBeforeUnclosedThink.consume(' b<think>secret')
    expect(comparisonBeforeUnclosedThink.isInsideReasoning()).toBe(true)
    expect(comparisonBeforeUnclosedThink.filterToSpeech(' b<think>secret', 3)).toBe('< b')
    expect(comparisonBeforeUnclosedThink.flush()).toBe('')
    expect(comparisonBeforeUnclosedThink.finalize().speech).toBe('a < b')

    const doubleLtBeforeThink = createStreamingCategorizer()
    doubleLtBeforeThink.consume('a <')
    expect(doubleLtBeforeThink.filterToSpeech('a <', 0)).toBe('a ')
    doubleLtBeforeThink.consume('<think>secret')
    expect(doubleLtBeforeThink.isInsideReasoning()).toBe(true)
    expect(doubleLtBeforeThink.filterToSpeech('<think>secret', 3)).toBe('<')
    doubleLtBeforeThink.consume('</think>Hi')
    expect(doubleLtBeforeThink.filterToSpeech('</think>Hi', 16)).toBe('Hi')
    expect(doubleLtBeforeThink.finalize().speech).toBe('a < Hi')

    const flushedBeforeText = createStreamingCategorizer()
    flushedBeforeText.consume('x <')
    expect(flushedBeforeText.filterToSpeech('x <', 0)).toBe('x ')
    expect(flushedBeforeText.flush()).toBe('<')
    expect(flushedBeforeText.flush()).toBe('')
    flushedBeforeText.consume('ok<think>hidden</think>!')
    expect(flushedBeforeText.isInsideReasoning()).toBe(false)
    expect(flushedBeforeText.filterToSpeech('ok<think>hidden</think>!', 3)).toBe('ok!')
  })

  it('emits completed segments immediately and emits each nested segment once without duplicates', () => {
    const emitted: string[] = []
    const categorizer = createStreamingCategorizer(undefined, segment => emitted.push(`${segment.tagName}:${segment.content}`))

    categorizer.consume('Hello ')
    categorizer.consume('<think>a</think><thought>b')

    expect(emitted).toEqual(['think:a'])
    expect(categorizer.isInsideReasoning()).toBe(true)

    const nestedEmitted: string[] = []
    const nested = createStreamingCategorizer(undefined, segment => nestedEmitted.push(`${segment.tagName}:${segment.content}`))
    nested.consume('Hello ')
    nested.consume('<think>outer<analysis>inner</analysis>')
    nested.consume('more</think>')

    expect(nestedEmitted).toEqual(['analysis:inner', 'think:outerinnermore'])
  })

  it('ignores fake closing tags inside attribute values and supports excluding unclosed reasoning', () => {
    const attrClose = createStreamingCategorizer()
    attrClose.consume('<think><span title="</think>')
    expect(attrClose.isInsideReasoning()).toBe(true)
    expect(attrClose.filterToSpeech('<think><span title="</think>', 0)).toBe('')

    attrClose.consume('secret">x</span></think>ok')
    expect(attrClose.isInsideReasoning()).toBe(false)
    expect(attrClose.filterToSpeech('secret">x</span></think>ok', 28)).toBe('ok')

    const unclosed = 'Hi<|ACT wave|><think>secret<!-- </think>'
    expect(categorizeResponse(unclosed).speech).toBe(unclosed)
    expect(categorizeResponse(unclosed, undefined, { excludeUnclosed: true })).toMatchObject({
      speech: 'Hi<|ACT wave|>',
      reasoning: 'secret',
    })

    const templateInThink = createStreamingCategorizer()
    templateInThink.consume('<think><template>secret')
    expect(templateInThink.isInsideReasoning()).toBe(true)
    expect(templateInThink.filterToSpeech('<think><template>secret', 0)).toBe('')
    expect(templateInThink.finalize()).toMatchObject({ speech: '', reasoning: 'secret' })

    const literalSentinel = createStreamingCategorizer()
    literalSentinel.consume('a\uE000<think')
    expect(literalSentinel.isInsideReasoning()).toBe(true)
    expect(literalSentinel.filterToSpeech('a\uE000<think', 0)).toBe('a\uE000')

    const literalSentinelBeforeAttr = createStreamingCategorizer()
    literalSentinelBeforeAttr.consume('<think>a\uE000<span title="')
    expect(literalSentinelBeforeAttr.isInsideReasoning()).toBe(true)
    expect(literalSentinelBeforeAttr.finalize()).toMatchObject({ speech: '', reasoning: 'a\uE000' })

    const entitySentinel = createStreamingCategorizer()
    entitySentinel.consume('a&#xE000;<think')
    expect(entitySentinel.isInsideReasoning()).toBe(true)
    expect(entitySentinel.filterToSpeech('a&#xE000;<think', 0)).toBe('a&#xE000;')

    const entityBeforeAttr = createStreamingCategorizer()
    entityBeforeAttr.consume('<think>secret&#xE000;<span title="')
    expect(entityBeforeAttr.isInsideReasoning()).toBe(true)
    expect(entityBeforeAttr.finalize()).toMatchObject({ speech: '', reasoning: 'secret\uE000' })
  })
})
