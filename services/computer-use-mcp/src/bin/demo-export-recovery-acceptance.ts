import process, { argv } from 'node:process'

import { pathToFileURL } from 'node:url'

import { createRecoveryDemo } from './drawing-recovery-demo'

/**
 * Capture a reproducible trace without opening a listener. Only the checked
 * frame contributes digests. They describe fixture bytes, not user documents.
 */
export async function runExportRecoveryAcceptance() {
  const demo = await createRecoveryDemo()
  try {
    const waiting = demo.snapshot()
    const checked = await demo.advance('/reconnect')
    const sha256AtReadback = demo.digests()
    const edited = await demo.advance('/edit')
    const ended = await demo.advance('/close')
    if (!checked || !edited || !ended)
      throw new Error('The fixture could not complete its readback sequence.')
    return { fixture: 'isolated-svg', frames: [waiting, checked, edited, ended], sha256AtReadback }
  }
  finally {
    await demo.close()
  }
}

/**
 * Run the isolated acceptance trace or serve the interactive preview on request.
 *
 * Call stack:
 * main
 *   -> runExportRecoveryAcceptance -> createRecoveryDemo
 *   -> startRecoveryPreview -> createRecoveryDemo
 */
async function main() {
  if (argv.length === 2) {
    console.info(JSON.stringify(await runExportRecoveryAcceptance(), null, 2))
    return
  }
  if (argv.length !== 3 || argv[2] !== '--preview')
    throw new Error('Invalid preview arguments.')

  const { startRecoveryPreview } = await import('./task-recovery-preview')
  const preview = await startRecoveryPreview()
  const stop = () => {
    void preview.close().catch(() => {
      process.exitCode = 1
      console.error('Could not close the drawing preview.')
    })
  }
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.info(`Drawing preview: ${preview.url} (Ctrl+C to stop)`)
}

if (argv[1] && pathToFileURL(argv[1]).href === import.meta.url) {
  main().catch(() => {
    process.exitCode = 1
    console.error('Drawing acceptance failed. Use no arguments or --preview.')
  })
}
