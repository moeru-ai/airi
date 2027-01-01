import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it } from 'vitest'

import { formatErrorHint, OperationalLibrary, parseLibraryCardMarkdown } from './library'

describe('operational reference library', () => {
  let userDir: string

  beforeEach(() => {
    userDir = mkdtempSync(join(tmpdir(), 'airi-library-'))
  })

  afterEach(() => {
    rmSync(userDir, { recursive: true, force: true })
  })

  it('loads all 16 built-in starter cards cleanly without personal paths', () => {
    const library = new OperationalLibrary()
    const cards = library.getCards()
    expect(cards).toHaveLength(16)
    expect(cards.filter(card => card.lane === 'terminal')).toHaveLength(10)
    expect(cards.filter(card => card.lane === 'desktop')).toHaveLength(5)
    expect(cards.filter(card => card.lane === 'general')).toHaveLength(1)

    for (const card of cards) {
      expect(card.id.length).toBeGreaterThan(0)
      expect(card.title.length).toBeGreaterThan(0)
      expect(card.doText.length).toBeGreaterThan(0)
      expect(card.avoidText.length).toBeGreaterThan(0)
      expect(card.whyText.length).toBeGreaterThan(0)
      expect(card.source).toBe('builtin')
      expect(card.body).not.toMatch(/C:\\Users\\a3361|F:\\airi-fork|E:\\research/i)
      expect(formatErrorHint(card).length).toBeLessThanOrEqual(280)
    }
  })

  it('matches error-triggered hints accurately for Windows terminal and desktop failures', () => {
    const library = new OperationalLibrary({ userDir })

    const driveTimeout = library.matchForError({
      tool: 'terminal_exec',
      command: 'Get-ChildItem -Path E: -Recurse -Force -ErrorAction SilentlyContinue',
      errorText: 'Command failed with exit code 124 (15010ms). Error output: "process timeout after 15000ms"',
      reasonCode: 'process_finished_without_business_proof',
    })
    expect(driveTimeout?.card.id).toBe('win-list-drive-shallow')
    expect(driveTimeout?.formattedHint).toContain('[Library reference: win-list-drive-shallow]')
    expect(driveTimeout?.formattedHint.length).toBeLessThanOrEqual(280)

    const chaining = library.matchForError({
      tool: 'terminal_exec',
      command: 'git status && git log -1',
      errorText: 'ParserError: The token \'&&\' is not a valid statement separator in this version.',
    })
    expect(chaining?.card.id).toBe('win-pwsh51-chaining')

    const posixFlag = library.matchForError({
      tool: 'terminal_exec',
      command: 'ls -la',
      errorText: 'ParameterBindingException: A parameter cannot be found that matches parameter name \'la\'.',
    })
    expect(posixFlag?.card.id).toBe('win-pwsh-no-posix-flags')

    const toctou = library.matchForError({
      tool: 'computer_act',
      args: { action: 'click', targetId: 't_1' },
      errorText: 'foreground_changed_toctou: active window changed before input dispatch',
      reasonCode: 'foreground_changed_toctou',
    })
    expect(toctou?.card.id).toBe('desktop-foreground-toctou-reobserve')

    const steamMissing = library.matchForError({
      tool: 'terminal_exec',
      command: 'Start-Process steam',
      errorText: 'Start-Process : The system cannot find the file specified',
    })
    expect(steamMissing?.card.id).toBe('win-steam-app-launch')
  })

  it('restricts unknown outcomes to safe read-only verification cards and skips approval blocks', () => {
    const library = new OperationalLibrary({ userDir })

    const unknownTerminal = library.matchForError({
      tool: 'terminal_exec',
      command: 'Set-Content -Path note.txt -Value hi',
      errorText: 'MCP response lost. outcome_unknown',
      reasonCode: 'outcome_unknown',
      isUnknownOutcome: true,
    })
    expect(unknownTerminal?.card.safeForUnknownOutcome).toBe(true)
    expect(unknownTerminal?.card.id).toBe('win-unknown-write-verify-only')

    const unknownTimeout = library.matchForError({
      tool: 'terminal_exec',
      command: 'Get-ChildItem -Path E: -Recurse',
      errorText: 'exit code 124 timed out after 15000ms',
      isUnknownOutcome: true,
    })
    expect(unknownTimeout?.card.safeForUnknownOutcome).toBe(true)

    expect(library.matchForError({
      tool: 'terminal_exec',
      command: 'Get-ChildItem E:\\',
      errorText: 'approval required',
      reasonCode: 'approval_pending',
    })).toBeUndefined()

    expect(library.matchForError({
      tool: 'terminal_exec',
      command: 'Get-ChildItem E:\\',
      errorText: 'rejected by user',
      reasonCode: 'approval_not_granted',
    })).toBeUndefined()
  })

  it('returns concise pre-turn hints only when triggers match', () => {
    const library = new OperationalLibrary({ userDir })
    const match = library.matchForTurn({
      lane: 'terminal',
      userText: 'See what folders are in the E drive root',
    })
    expect(match?.cards.map(c => c.id)).toEqual(['win-list-drive-shallow'])
    expect(match?.formattedPrompt.length).toBeLessThanOrEqual(220)
    expect(match?.formattedPrompt).toContain('[Pitfall reference]')

    expect(library.matchForTurn({
      lane: 'terminal',
      userText: 'Print the length of the PATH environment variable',
    })).toBeUndefined()
  })

  it('scaffolds user shelf, hot-reloads new/override/disabled cards, and skips malformed markdown', () => {
    const library = new OperationalLibrary({ userDir })
    library.ensureUserLibraryScaffold()

    expect(existsSync(join(userDir, 'terminal'))).toBe(true)
    expect(existsSync(join(userDir, 'desktop'))).toBe(true)
    expect(readFileSync(join(userDir, 'README.md'), 'utf8')).toContain('no AIRI restart needed')

    const customPath = join(userDir, 'terminal', 'custom-tip.md')
    writeFileSync(customPath, `---
id: custom-git-tip
title: Limit git history lines
lane: terminal
priority: 99
preTurn: false
safeForUnknownOutcome: false
triggers: [git, history]
errorPatterns: [git_custom_timeout]
commandPatterns: [git log]
---
- **Do**: use \`git log -n 10 --oneline\`
- **Avoid**: running \`git log -p\` without limits
- **Why**: full patch output floods the context
`, 'utf8')

    // Override existing built-in card
    writeFileSync(join(userDir, 'terminal', 'override-shallow.md'), `---
id: win-list-drive-shallow
title: Custom drive listing rule
lane: terminal
priority: 100
preTurn: true
triggers: [drive, root directory]
errorPatterns: [exit code 124, timeout]
commandPatterns: [-Recurse]
---
- **Do**: use \`Get-ChildItem -Depth 1\`
- **Avoid**: full-drive \`-Recurse\`
- **Why**: avoid the 15s timeout
`, 'utf8')

    // Disable a built-in card
    writeFileSync(join(userDir, 'terminal', 'disable-utf8.md'), `---
id: win-utf8-output-encoding
title: Disable UTF8
enabled: false
---
`, 'utf8')

    // Malformed file must not break library loading
    writeFileSync(join(userDir, 'terminal', 'broken.md'), 'no frontmatter at all', 'utf8')

    const cards = library.getCards()
    expect(cards.find(c => c.id === 'custom-git-tip')?.source).toBe('user')
    expect(cards.find(c => c.id === 'win-list-drive-shallow')?.title).toBe('Custom drive listing rule')
    expect(cards.find(c => c.id === 'win-list-drive-shallow')?.source).toBe('user')
    expect(cards.find(c => c.id === 'win-utf8-output-encoding')).toBeUndefined()

    const customMatch = library.matchForError({
      tool: 'terminal_exec',
      command: 'git log -p',
      errorText: 'git_custom_timeout',
    })
    expect(customMatch?.card.id).toBe('custom-git-tip')
    expect(library.getStats()['custom-git-tip']?.errorHintCount).toBe(1)

    library.recordRescue('custom-git-tip')
    expect(library.getStats()['custom-git-tip']?.rescuedCount).toBe(1)
  })

  it('supports lookup TOC, exact cardId, and Chinese/English keyword search', () => {
    const library = new OperationalLibrary({ userDir })

    const toc = library.lookup({})
    expect(toc.ok).toBe(true)
    expect(toc.mode).toBe('toc')
    expect(toc.toc).toHaveLength(16)

    const byId = library.lookup({ cardId: 'win-list-drive-shallow' })
    expect(byId.ok).toBe(true)
    expect(byId.mode).toBe('card')
    expect(byId.cards[0]?.id).toBe('win-list-drive-shallow')

    const missing = library.lookup({ cardId: 'does-not-exist' })
    expect(missing.ok).toBe(false)

    const zhSearch = library.lookup({ query: 'E drive recursion timeout', lane: 'terminal', limit: 2 })
    expect(zhSearch.ok).toBe(true)
    expect(zhSearch.mode).toBe('search')
    expect(zhSearch.cards[0]?.id).toBe('win-list-drive-shallow')

    const enSearch = library.lookup({ query: 'powershell &&', lane: 'terminal', limit: 2 })
    expect(enSearch.cards[0]?.id).toBe('win-pwsh51-chaining')
  })

  it('parses multiline YAML arrays and English body labels', () => {
    const parsed = parseLibraryCardMarkdown(`---
id: demo-card
title: Demo
triggers:
  - foo
  - bar
errorPatterns:
  - boom
---
- **Do**: run safe command
- **Avoid**: run risky command
- **Why**: keeps state clean
`, { relativePath: 'desktop/demo-card.md', source: 'user' })
    expect(parsed?.lane).toBe('desktop')
    expect(parsed?.triggers).toEqual(['foo', 'bar'])
    expect(parsed?.errorPatterns).toEqual(['boom'])
    expect(parsed?.doText).toBe('run safe command')
    expect(parsed?.avoidText).toBe('run risky command')
    expect(parsed?.whyText).toBe('keeps state clean')
  })
})
