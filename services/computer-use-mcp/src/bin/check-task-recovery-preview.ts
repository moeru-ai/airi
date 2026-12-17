import type { Browser, Page } from 'playwright'

import process, { argv } from 'node:process'

import { deepEqual, equal, match, ok } from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chromium } from 'playwright'

import { startRecoveryPreview } from './task-recovery-preview'

async function checkStage(page: Page, stage: string, progress: RegExp, reads?: number) {
  await page.locator(`#session[data-stage="${stage}"][aria-busy="false"]`).waitFor()
  match(await page.getByRole('status').textContent() ?? '', progress)
  if (reads !== undefined) {
    equal(await page.locator('#writes').textContent(), '3 次')
    equal(await page.locator('#reads').textContent(), `${reads} 次`)
  }
}

async function checkLostResponse(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const preview = await startRecoveryPreview()
  try {
    const origin = new URL(preview.url).origin
    let posts = 0
    await context.route('**/*', (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin)
        return route.abort()
      if (url.pathname === '/reconnect' && request.method() === 'POST')
        posts++
      return route.continue()
    })
    const page = await context.newPage()
    // This source runs in Chromium. The service itself has no DOM types.
    await page.addInitScript({ content: `
(() => {
      const send = window.fetch.bind(window)
      window.fetch = async (input, init) => {
        const response = await send(input, init)
        if (input === '/reconnect' && init?.method === 'POST' && response.ok) {
          document.documentElement.dataset.testResponse = String(response.status)
          throw new TypeError('The fixture dropped the response after delivery.')
        }
        return response
      }
})()
` })
    page.setDefaultTimeout(6000)
    await page.goto(preview.url)
    await checkStage(page, 'waiting', /2\/3/, 2)
    await page.locator('#reconnect').click()
    await page.locator('#session[data-stage="offline"][aria-busy="false"]').waitFor()
    ok(await page.locator('#commands').isHidden())
    ok(await page.locator('#counts').isHidden())
    equal(await page.locator('html').getAttribute('data-test-response'), '200')
    await page.locator('#refresh').click()
    await checkStage(page, 'checked', /3\/3/, 3)
    equal(posts, 1)
    console.info('Lost-response recovery passed: one POST; GET refreshed the readback without replay.')
  }
  finally {
    await context.close().finally(() => preview.close())
  }
}

async function checkEditBeforeReconnect(browser: Browser) {
  const context = await browser.newContext({ serviceWorkers: 'block' })
  const preview = await startRecoveryPreview()
  try {
    const origin = new URL(preview.url).origin
    const posts: string[] = []
    await context.route('**/*', (route) => {
      const request = route.request()
      const url = new URL(request.url())
      if (url.origin !== origin)
        return route.abort()
      if (request.method() === 'POST')
        posts.push(url.pathname)
      return route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(6000)
    await page.goto(preview.url)
    await checkStage(page, 'waiting', /2\/3/, 2)
    await page.locator('#edit').click()
    await checkStage(page, 'edited', /2\/3/, 2)
    ok(await page.locator('#reconnect').isDisabled())
    equal(await page.locator('#files li[data-state="matched"]').count(), 2)
    equal(await page.locator('#files li[data-state="changed"]').count(), 1)
    await page.reload()
    await checkStage(page, 'edited', /2\/3/, 2)
    ok(await page.locator('#reconnect').isDisabled())
    deepEqual(posts, ['/edit'])
    console.info('Edit before reconnect passed: two valid drawings, no obsolete read or repeat export.')
  }
  finally {
    await context.close().finally(() => preview.close())
  }
}

/**
 * Use the local preview with an isolated browser profile. No existing browser or user files participate.
 *
 * checkPreview -> startRecoveryPreview -> Chromium -> fixture readback -> edit -> close
 */
async function checkPreview() {
  const output = argv.includes('--capture') ? await mkdtemp(join(tmpdir(), 'airi-export-preview-')) : undefined
  const browser = await chromium.launch({ headless: true })
  try {
    const preview = await startRecoveryPreview()
    try {
      const origin = new URL(preview.url).origin
      const calls: string[] = []
      const errors: string[] = []
      const context = await browser.newContext({
        serviceWorkers: 'block',
        locale: 'zh-CN',
        viewport: { width: 1120, height: 760 },
        colorScheme: 'light',
      })

      // Only the fixture server can receive requests from the isolated page.
      await context.route('**/*', (route) => {
        const request = route.request()
        const url = new URL(request.url())
        if (url.origin !== origin) {
          errors.push('External request')
          return route.abort()
        }
        if (request.method() === 'POST') {
          calls.push(url.pathname)
          if (request.postData() || url.search)
            errors.push('Unexpected payload')
        }
        return route.continue()
      })

      const page = await context.newPage()
      page.setDefaultTimeout(6000)
      page.on('pageerror', () => errors.push('Page error'))
      page.on('console', (message) => {
        if (['error', 'warning'].includes(message.type()))
          errors.push(message.type())
      })

      async function capture(name: string) {
        if (output)
          await page.screenshot({ path: join(output, `${name}.png`), fullPage: true })
      }

      await page.goto(preview.url)
      equal(new URL(page.url()).origin, origin)
      match(await page.title(), /AIRI/)
      await checkStage(page, 'waiting', /2\/3/, 2)
      ok(await page.locator('#edit').isEnabled())
      await capture('01-paused')
      await page.setViewportSize({ width: 375, height: 820 })
      ok(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
      await capture('01-paused-mobile')
      await page.setViewportSize({ width: 1120, height: 760 })

      await page.getByRole('button', { name: '重连并只读核验 C.svg' }).dblclick()
      await checkStage(page, 'checked', /3\/3/, 3)
      deepEqual(calls, ['/reconnect'])
      ok(await page.locator('#reconnect').isDisabled())
      await capture('02-verified')

      await page.getByRole('button', { name: '模拟修改 C 的源图' }).press('Enter')
      await checkStage(page, 'edited', /2\/3/, 3)
      ok(await page.locator('#edit').isDisabled())
      await capture('03-edited')
      await page.emulateMedia({ colorScheme: 'dark' })
      await page.setViewportSize({ width: 375, height: 820 })
      ok(await page.evaluate('document.documentElement.scrollWidth <= window.innerWidth'))
      await capture('03-edited-mobile')
      await page.setViewportSize({ width: 1120, height: 760 })
      await page.emulateMedia({ colorScheme: 'light' })

      await page.getByRole('button', { name: '结束本次核验' }).click()
      await checkStage(page, 'ended', /核验已结束/)
      ok(await page.locator('#commands').isHidden())
      ok(await page.locator('#counts').isHidden())
      await capture('04-ended')
      await page.reload()
      await checkStage(page, 'ended', /核验已结束/)
      deepEqual(calls, ['/reconnect', '/edit', '/close'])
      deepEqual(errors, [])
      await context.close()
      console.info('Preview passed: 2/3 -> 3/3 -> 2/3 -> ended. Three writes. No duplicate POST.')
      if (output)
        console.info('Captures:', output)
    }
    finally {
      await preview.close()
    }
    await checkLostResponse(browser)
    await checkEditBeforeReconnect(browser)
  }
  finally {
    await browser.close()
  }
}

checkPreview().catch((error) => {
  process.exitCode = 1
  console.error(error)
})
