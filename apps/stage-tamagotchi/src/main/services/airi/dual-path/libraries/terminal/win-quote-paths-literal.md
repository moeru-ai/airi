---
id: win-quote-paths-literal
title: Quote paths and prefer LiteralPath
lane: terminal
priority: 80
preTurn: false
safeForUnknownOutcome: false
triggers: [path, spaces, brackets, file not found, Program Files]
errorPatterns: [Cannot find path, ItemNotFoundException, WildcardPatternException, positional parameter cannot be found]
commandPatterns: [Get-ChildItem, Get-Content, Get-Item, Test-Path, Set-Location]
---
- **Do**: wrap paths in single quotes and prefer `-LiteralPath` (e.g. `Get-Item -LiteralPath 'C:\Program Files\...'`)
- **Avoid**: writing paths with spaces unquoted, or using the default `-Path` for filenames containing `[` `]`
- **Why**: unquoted spaces get split into multiple arguments, and `-Path` treats `[` `]` as wildcards, so the file cannot be found.
