import { matchKey } from '../classification/evidence'
import { hits } from '../interpretation/v5/language-v4'

export { hits }

const words = new Intl.Segmenter('und', { granularity: 'word' })
const cue = (key, forms) => ({ key, forms: forms.split('|') })

export const relations = [
  cue('prefer', 'prefer|prefers|preferred|like|likes|liked|पसंद|পছন্দ|pasand|好き'),
  cue('use', 'use|uses|used|इस्तेमाल|ব্যবহার|istemal|使う|使った|使っている'),
  cue('visit', 'visit|visits|visited|गया|गई|গিয়েছিল|gaya|訪れた'),
  cue('watch', 'watch|watches|watched|देखा|দেখেছিল|dekha|見た'),
  cue('recommend', 'recommend|recommends|recommended|सुझाया|সুপারিশ|suggest kiya|勧めた'),
  cue('mentor', 'mentor|mentors|mentored'),
  cue('mention', 'mention|mentions|mentioned|ज़िक्र|উল্লেখ|zikr|言及した'),
  cue('collect', 'collect|collects|collected'),
]

export const syntax = {
  recall: ['what', 'which', 'did', 'does', 'do', 'where', 'who', 'remember', 'क्या', 'कौन', 'কি', 'কী', 'কোন', 'kya', 'kaunsa', '何', 'どれ', 'どこ'],
  objectQuestion: ['what', 'which', 'where', 'क्या', 'कौन', 'কি', 'কী', 'কোন', 'kya', 'kaunsa', '何', 'どれ', 'どこ'],
  polarQuestion: ['did', 'does', 'do', 'क्या', 'কি', 'kya'],
  pronoun: ['he', 'she', 'they', 'वह', 'उसने', 'সে', 'তিনি', 'woh', '彼', '彼女'],
  speaker: ['i', 'मैं', 'मुझे', 'আমি', 'main', '私'],
  addressee: ['you', 'तुम', 'आप', 'তুমি', 'tum', 'あなた'],
  negate: ['not', 'never', 'didn\'t', 'doesn\'t', 'don\'t', 'नहीं', 'नही', 'না', 'নয়', 'nahi', 'nahin', 'nhi', 'ない', 'なかった'],
  plan: ['plan to', 'plans to', 'planned to', 'going to', 'will', 'योजना', 'পরিকল্পনা', 'plan hai', '予定'],
  possible: ['might', 'maybe', 'perhaps', 'शायद', 'হয়তো', 'shayad', 'かもしれない'],
  hypothetical: ['if', 'would', 'अगर', 'যদি', 'agar', 'もし'],
  report: ['said', 'heard', 'according to', 'कहा', 'বলল', 'bola', 'と言った', 'らしい'],
  past: ['formerly', 'previously', 'used to', 'earlier', 'पहले', 'আগে', 'pehle', '以前'],
  now: ['now', 'currently', 'अब', 'এখন', 'ab', '今'],
  correction: ['actually', 'correction', 'instead', 'असल में', 'আসলে', 'asal mein', '訂正'],
  timeVague: ['last', 'recently', 'then', 'कल', 'গতকাল', 'kal', '昨日'],
  contrast: ['but', 'however', 'लेकिन', 'কিন্তু', 'lekin', 'しかし'],
}

export function span(source, start, end) {
  return { unit: 'utf16', sourceId: source.id, revision: source.revision, start, end, text: source.text.slice(start, end) }
}

export function lex(text) {
  const segments = [...words.segment(text)].filter(segment => segment.isWordLike)
  return segments.map(segment => ({ key: matchKey(segment.segment), start: segment.index, end: segment.index + segment.segment.length }))
}

const quoteEnd = new Map([['"', '"'], ['“', '”'], ['「', '」'], ['『', '』'], ['‘', '’']])

export function clauses(source) {
  const text = source.text
  const contrasts = new Map(hits(text, syntax.contrast).map(hit => [hit.start, hit]))
  const result = []
  let start = 0
  let quotedUntil
  let hasQuote = false
  function push(end, question = false) {
    const value = text.slice(start, end)
    const body = value.trim()
    if (body) {
      const left = start + value.indexOf(body)
      result.push({ ...span(source, left, left + body.length), question, hasQuote, unclosedQuote: !!quotedUntil })
    }
    hasQuote = false
  }
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (quotedUntil) {
      if (ch === quotedUntil)
        quotedUntil = undefined
      continue
    }
    if (quoteEnd.has(ch)) {
      quotedUntil = quoteEnd.get(ch)
      hasQuote = true
      continue
    }
    const contrast = contrasts.get(i)
    const decimalOrName = ch === '.' && /[\p{L}\p{N}]/u.test(text[i + 1] ?? '')
    if (contrast || (!decimalOrName && /[.!?。？！;；।\n]/u.test(ch))) {
      push(i, /[?？]/u.test(ch))
      if (contrast)
        i = contrast.end - 1
      start = i + 1
    }
  }
  push(text.length)
  return result
}

export function relationHits(text) {
  const frames = relations.flatMap(entry => hits(text, entry.forms).map(hit => ({ ...hit, key: entry.key })))
  // 「見なかった」 and 「使わない」 contain inflected stems.
  for (const [form, key] of [['見なかった', 'watch'], ['使わない', 'use']]) {
    for (const hit of hits(text, [form]))
      frames.push({ ...hit, key })
  }
  return frames.sort((a, b) => a.start - b.start || b.end - a.end)
}
