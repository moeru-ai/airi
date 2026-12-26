import en from '@proj-airi/i18n/locales/en'
import zhHans from '@proj-airi/i18n/locales/zh-Hans'

import { createCoreContext, translate } from '@intlify/core'
import { resolveSupportedLocale } from '@proj-airi/i18n'

const locales = { 'en': en, 'zh-Hans': zhHans }

function html(text: string) {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
}

function previewLocale(acceptLanguage?: string) {
  const primary = acceptLanguage?.split(/[,;]/, 1)[0]?.trim()
  try {
    return resolveSupportedLocale(Intl.getCanonicalLocales(primary)[0], Object.keys(locales))
  }
  catch {
    // A wildcard or malformed browser preference is not a language tag.
    return 'en'
  }
}

/** The document owns its labels. Two tabs can use different languages for the same local session. */
export function previewPage(acceptLanguage?: string) {
  const locale = previewLocale(acceptLanguage)
  const context = createCoreContext({ locale, messages: locales, fallbackLocale: 'en' })
  const t = (key: string, values: Record<string, number> = {}) => String(translate(context, key, values))

  // The client has no template runtime. Only the three fixture files can contribute to progress.
  const messages = {
    progress: [0, 1, 2, 3].map(count => t('stage.chat.export-recovery-preview.progress', { count, total: 3 })),
    closed: t('stage.chat.export-recovery-preview.closed'),
    unknown: t('stage.chat.export-recovery-preview.local.unknown'),
    labels: {
      matched: t('stage.chat.export-recovery-preview.state.matched'),
      unknown: t('stage.chat.export-recovery-preview.state.waiting'),
      changed: t('stage.chat.export-recovery-preview.state.stale'),
      mismatch: t('stage.chat.export-recovery-preview.state.mismatch'),
    },
    waiting: [t('stage.chat.export-recovery-preview.local.waiting'), t('stage.chat.export-recovery-preview.local.waiting-detail')],
    checked: [t('stage.chat.export-recovery-preview.local.checked'), t('stage.chat.export-recovery-preview.local.checked-detail')],
    edited: [t('stage.chat.export-recovery-preview.local.edited'), t('stage.chat.export-recovery-preview.local.edited-detail')],
    mismatch: [t('stage.chat.export-recovery-preview.local.mismatch'), t('stage.chat.export-recovery-preview.local.mismatch-detail')],
    offline: [t('stage.chat.export-recovery-preview.local.offline'), t('stage.chat.export-recovery-preview.local.offline-detail')],
    ended: [t('stage.chat.export-recovery-preview.local.ended'), t('stage.chat.export-recovery-preview.local.ended-detail')],
  }
  const document = `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${html(t('stage.chat.export-recovery-preview.local.heading'))} · AIRI</title>
  <link rel="stylesheet" href="/preview.css">
  <script defer src="/preview.js"></script>
</head>
<body>
  <main>
    <header>
      <strong>AIRI</strong><span>${html(t('stage.chat.export-recovery-preview.local.product'))}</span>
      <span class="scope">${html(t('stage.chat.export-recovery-preview.local.scope'))}</span>
    </header>
    <h1>${html(t('stage.chat.export-recovery-preview.local.heading'))}</h1>
    <p class="intro">${html(t('stage.chat.export-recovery-preview.local.intro'))}</p>
    <article id="session" aria-busy="true" data-messages="${html(JSON.stringify(messages))}">
      <section class="report" aria-label="${html(t('stage.chat.export-recovery-preview.local.files'))}">
        <h2>${html(t('stage.chat.export-recovery-preview.local.files'))}</h2>
        <p id="progress" role="status" aria-atomic="true">${html(t('stage.chat.export-recovery-preview.local.loading'))}</p>
        <ul id="files"></ul>
        <dl id="counts" hidden>
          <div><dt>${html(t('stage.chat.export-recovery-preview.local.writes'))}</dt><dd id="writes"></dd></div>
          <div><dt>${html(t('stage.chat.export-recovery-preview.local.reads'))}</dt><dd id="reads"></dd></div>
        </dl>
      </section>
      <section class="actions" aria-labelledby="heading">
        <h2 id="heading" tabindex="-1">${html(t('stage.chat.export-recovery-preview.local.connecting'))}</h2>
        <p id="detail"></p>
        <div id="commands">
          <button type="button" id="reconnect" disabled>${html(t('stage.chat.export-recovery-preview.local.reconnect'))}</button>
          <button type="button" id="edit" disabled>${html(t('stage.chat.export-recovery-preview.local.edit'))}</button>
          <button type="button" id="close" disabled>${html(t('stage.chat.export-recovery-preview.local.close'))}</button>
        </div>
        <button type="button" id="refresh" hidden>${html(t('stage.chat.export-recovery-preview.local.refresh'))}</button>
      </section>
    </article>
    <footer>${html(t('stage.chat.export-recovery-preview.local.basis'))}</footer>
    <noscript>${html(t('stage.chat.export-recovery-preview.local.javascript'))}</noscript>
  </main>
</body>
</html>`
  return { locale, document }
}

export const previewCss = `
:root {
  color-scheme: light dark;
  --paper: light-dark(#f6f8fb, #10151c);
  --panel: light-dark(#fff, #1a202a);
  --ink: light-dark(#182235, #f0f4fb);
  --muted: light-dark(#53637a, #aebdd2);
  --line: light-dark(#dbe2ec, #364251);
  --accent: light-dark(#2457b8, #9fc2ff);
  --on-accent: light-dark(white, #102244);
  --success: light-dark(#117055, #87dec0);
  --warning: light-dark(#955008, #ffd194);
}
* { box-sizing: border-box }
body {
  margin: 0; background: var(--paper); color: var(--ink);
  font: 15px/1.6 "DM Sans Variant", "DM Sans", ui-sans-serif, system-ui, sans-serif;
  font-variant-numeric: tabular-nums;
}
main { max-width: 920px; margin: 0 auto; padding: clamp(20px, 6vh, 68px) 24px 32px }
header { display: flex; gap: 12px; align-items: center; color: var(--muted); font-size: 14px }
strong { letter-spacing: .06em; color: var(--accent); font-size: 20px; font-weight: 800 }
.scope { margin-left: auto; font-size: 13px }
h1, h2, p, dl, dd, ul { margin: 0 }
h1 { margin: clamp(28px, 6vh, 64px) 0 4px; font-size: clamp(26px, 4vw, 36px); letter-spacing: -.03em }
h2 { font-size: 18px; line-height: 1.4 }
p, footer, dt { color: var(--muted) }
article {
  display: grid; grid-template-columns: 1.15fr 1fr; margin: 26px 0 16px;
  border-radius: 22px; border: 1px solid var(--line); background: var(--panel);
  box-shadow: 0 8px 32px #19264308;
}
section { padding: clamp(22px, 4vw, 36px) }
.report { display: grid; grid-template-columns: 1fr auto; align-content: start; gap: 16px 4px }
#progress { color: var(--accent); font-weight: 650 }
ul, dl { padding: 0; grid-column: 1 / -1 }
li, dl:not([hidden]), dl div { display: flex; align-items: center; gap: 10px }
li { justify-content: space-between; border-bottom: 1px solid var(--line); padding: 15px 0; font-weight: 600 }
li span { color: var(--warning); font-size: 14px; font-weight: 500; text-align: right }
li[data-state="matched"] span { color: var(--success) }
dl:not([hidden]) { flex-wrap: wrap; gap: 8px 24px; font-size: 14px }
dd { font-weight: 600 }
.actions { border-left: 1px solid var(--line) }
#detail { margin: 12px 0 22px; min-height: 3.2em }
button {
  width: 100%; min-height: 44px; border: 1px solid transparent; border-radius: 12px;
  padding: 10px 14px; font: inherit; font-weight: 600; cursor: pointer;
  background: var(--accent); color: var(--on-accent);
}
button + button { margin-top: 8px }
button:disabled { cursor: default; background: var(--paper); color: var(--muted) }
button:enabled:hover { filter: brightness(.93) }
button:focus-visible { outline: 2px solid var(--accent); outline-offset: 3px }
h2:focus { outline: none }
footer { font-size: 13px }
@media (max-width: 680px) {
  main { padding: 20px 16px }
  header { gap: 8px; font-size: 12px }
  h1 { margin-top: 22px }
  article { grid-template-columns: 1fr; margin-top: 18px }
  section { padding: 20px }
  .actions { border: 0; border-top: 1px solid var(--line) }
  #detail { min-height: 0; margin: 8px 0 16px }
  .report { gap: 10px 4px }
  li { padding: 10px 0 }
}
`

// The client accepts only the three fixture files. It never turns response data into HTML, routes or tool calls.
export const previewScript = `
'use strict'
const byId = id => document.getElementById(id)
const session = byId('session')
const messages = JSON.parse(session.dataset.messages)
const files = byId('files')
const buttons = [byId('reconnect'), byId('edit'), byId('close')]
const refresh = byId('refresh')
const heading = byId('heading')
let nonce
let busy = false

function classify(step) {
  if (step.freshness === 'changed' || step.freshness === 'dependency_changed')
    return 'changed'
  if (step.freshness !== 'unchanged' || (step.authorization !== 'granted' && step.authorization !== 'not_required') || step.dispatch !== 'delivered')
    return 'unknown'
  if (step.result === 'verified')
    return 'matched'
  return step.result === 'not_verified' ? 'mismatch' : 'unknown'
}

function show(stage) {
  const [title, detail] = messages[stage]
  session.dataset.stage = stage
  heading.textContent = title
  byId('detail').textContent = detail
  byId('commands').hidden = stage === 'ended' || stage === 'offline'
  refresh.hidden = stage !== 'offline'
  if (stage === 'ended' || stage === 'offline') {
    files.replaceChildren()
    byId('counts').hidden = true
    byId('progress').textContent = stage === 'ended' ? messages.closed : messages.unknown
  }
}

function render({ stage, steps, metrics }) {
  if (stage === 'ended') {
    nonce = undefined
    show(stage)
    return
  }

  if (!['waiting', 'checked', 'edited'].includes(stage) || !Array.isArray(steps) || steps.length !== 3)
    throw new Error()
  if (![metrics.writeAttempts, metrics.reads].every(value => Number.isSafeInteger(value) && value >= 0))
    throw new Error()

  const states = ['a', 'b', 'c'].map(id => {
    const matches = steps.filter(step => step.stepId === id)
    if (matches.length !== 1) throw new Error()
    return classify(matches[0])
  })

  files.replaceChildren(...states.map((state, index) => {
    const row = document.createElement('li')
    row.dataset.state = state
    row.textContent = 'ABC'[index] + '.svg'
    const label = document.createElement('span')
    label.textContent = messages.labels[state]
    row.append(label)
    return row
  }))
  const count = states.filter(state => state === 'matched').length
  byId('progress').textContent = messages.progress[count]
  byId('counts').hidden = false
  byId('writes').textContent = metrics.writeAttempts
  byId('reads').textContent = metrics.reads

  if (states[0] !== 'matched' || states[1] !== 'matched')
    throw new Error()
  const third = steps.find(step => step.stepId === 'c')
  if (stage === 'waiting' && third.result === 'unknown' && third.freshness === 'unchanged'
      && (third.authorization === 'granted' || third.authorization === 'not_required') && third.dispatch === 'delivered') {
    show(stage)
    byId('reconnect').disabled = false
    byId('edit').disabled = false
  }
  else if (stage === 'checked' && count === states.length) {
    show(stage)
    byId('edit').disabled = false
  }
  else if (stage === 'edited' && states[2] === 'changed') {
    show(stage)
    byId('close').disabled = false
  }
  else if (states[2] === 'mismatch') {
    show('mismatch')
    byId('close').disabled = false
  }
  else {
    throw new Error()
  }
}

async function request(path) {
  if (busy) return
  busy = true
  session.setAttribute('aria-busy', 'true')
  buttons.forEach(button => { button.disabled = true })
  refresh.disabled = true
  const initial = path === '/state'
  try {
    const response = await fetch(path, {
      method: initial ? 'GET' : 'POST',
      headers: { 'X-Airi-Preview': initial ? 'init' : nonce },
      credentials: 'omit', mode: 'same-origin', cache: 'no-store', redirect: 'error',
      signal: AbortSignal.timeout(12000),
    })
    if (!response.ok) throw new Error()
    if (initial) nonce = response.headers.get('X-Airi-Preview')
    if (!nonce) throw new Error()
    render(await response.json())
  }
  catch {
    nonce = undefined
    show('offline')
  }
  finally {
    session.setAttribute('aria-busy', 'false')
    busy = false
    refresh.disabled = false
    if (!initial || session.dataset.stage === 'offline') heading.focus()
  }
}

byId('reconnect').addEventListener('click', () => request('/reconnect'))
byId('edit').addEventListener('click', () => request('/edit'))
byId('close').addEventListener('click', () => request('/close'))
refresh.addEventListener('click', () => request('/state'))
request('/state')
`
