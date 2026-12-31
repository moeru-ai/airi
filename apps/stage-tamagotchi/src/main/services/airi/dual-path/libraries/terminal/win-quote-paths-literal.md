---
id: win-quote-paths-literal
title: 路径加引号并用 LiteralPath
lane: terminal
priority: 80
preTurn: false
safeForUnknownOutcome: false
triggers: [路径, 空格, 方括号, 文件不存在, Program Files]
errorPatterns: [Cannot find path, ItemNotFoundException, WildcardPatternException, positional parameter cannot be found]
commandPatterns: [Get-ChildItem, Get-Content, Get-Item, Test-Path, Set-Location]
---
- **建议**：路径用单引号包裹并优先传 `-LiteralPath`（如 `Get-Item -LiteralPath 'C:\Program Files\...'`）
- **不建议**：裸写含空格的路径，或对含 `[` `]` 的文件名用默认 `-Path`
- **为什么**：未加引号的空格会被拆成多个参数，而 `-Path` 会把 `[` `]` 当通配符导致查不到文件。
