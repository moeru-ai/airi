// The local acceptance server exposes these three assets only. No script or style needs an inline CSP exception.
export const previewHtml = `<!doctype html>
<html lang="zh-Hans">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>图纸导出核验 · AIRI</title>
  <link rel="stylesheet" href="/preview.css">
  <script defer src="/preview.js"></script>
</head>
<body>
  <main>
    <header>
      <strong>AIRI</strong><span>Computer Use</span>
      <span class="scope">本机隔离演示</span>
    </header>
    <h1>图纸导出核验</h1>
    <p class="intro">只核对本次生成的 SVG 样本，不访问你的图纸。</p>
    <article id="session" aria-busy="true">
      <section class="report" aria-label="文件清单">
        <h2>文件清单</h2>
        <p id="progress" role="status" aria-atomic="true">正在读取记录</p>
        <ul id="files"></ul>
        <dl id="counts" hidden>
          <div><dt>尝试写入</dt><dd id="writes"></dd></div>
          <div><dt>只读核验</dt><dd id="reads"></dd></div>
        </dl>
      </section>
      <section class="actions" aria-labelledby="heading">
        <h2 id="heading" tabindex="-1">正在连接</h2>
        <p id="detail"></p>
        <div id="commands">
          <button type="button" id="reconnect" disabled>重连并只读核验 C.svg</button>
          <button type="button" id="edit" disabled>模拟修改 C 的源图</button>
          <button type="button" id="close" disabled>结束本次核验</button>
        </div>
        <button type="button" id="refresh" hidden>重新读取状态</button>
      </section>
    </article>
    <footer>核验依据：源图版本及导出文件的 SHA-256 摘要。未检查图纸的视觉内容。</footer>
    <noscript>请启用 JavaScript 后重新打开本机演示。</noscript>
  </main>
</body>
</html>`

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

function show(stage, title, detail) {
  session.dataset.stage = stage
  heading.textContent = title
  byId('detail').textContent = detail
  byId('commands').hidden = stage === 'ended' || stage === 'offline'
  refresh.hidden = stage !== 'offline'
  if (stage === 'ended' || stage === 'offline') {
    files.replaceChildren()
    byId('counts').hidden = true
    byId('progress').textContent = stage === 'ended' ? '核验已结束' : '当前进度未知'
  }
}

function render({ stage, steps, metrics }) {
  if (stage === 'ended') {
    nonce = undefined
    show(stage, '本次核验已结束', '本次记录已失效。可以关闭此页。')
    return
  }

  if (!['waiting', 'checked', 'edited'].includes(stage) || !Array.isArray(steps) || steps.length !== 3)
    throw new Error()
  if (![metrics.writeAttempts, metrics.reads].every(value => Number.isSafeInteger(value) && value >= 0))
    throw new Error()

  const labels = { matched: '版本与摘要一致', unknown: '结果待核验', changed: '旧记录已失效', mismatch: '摘要不符' }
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
    label.textContent = labels[state]
    row.append(label)
    return row
  }))
  const count = states.filter(state => state === 'matched').length
  byId('progress').textContent = '已核对 ' + count + '/' + states.length + ' 份'
  byId('counts').hidden = false
  byId('writes').textContent = metrics.writeAttempts + ' 次'
  byId('reads').textContent = metrics.reads + ' 次'

  if (states[0] !== 'matched' || states[1] !== 'matched')
    throw new Error()
  const third = steps.find(step => step.stepId === 'c')
  if (stage === 'waiting' && third.result === 'unknown' && third.freshness === 'unchanged'
      && (third.authorization === 'granted' || third.authorization === 'not_required') && third.dispatch === 'delivered') {
    show(stage, '断线，核验暂停', 'C.svg 的导出请求已送达，但结果还不确定。重连只读取文件，不会再次导出。')
    byId('reconnect').disabled = false
    byId('edit').disabled = false
  }
  else if (stage === 'checked' && count === states.length) {
    show(stage, '三份图纸均已核对', 'C.svg 的版本和摘要都匹配。现在可以模拟修改源图，检查哪些核验记录会失效。')
    byId('edit').disabled = false
  }
  else if (stage === 'edited' && states[2] === 'changed') {
    show(stage, '只有 C.svg 的旧记录失效', '源图版本已变。A.svg 和 B.svg 的记录仍然有效。演示不会重新导出文件。')
    byId('close').disabled = false
  }
  else if (states[2] === 'mismatch') {
    show('mismatch', '文件摘要不符', '请检查 C.svg 的来源。本次核验不能确认导出成功。')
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
    show('offline', '暂时无法核实进度', '请重新读取本机状态。此操作不会重发上一个请求。')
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
