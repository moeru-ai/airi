---
id: win-pwsh51-chaining
title: PowerShell 5.1 命令串联
lane: terminal
priority: 95
preTurn: false
safeForUnknownOutcome: false
triggers: [powershell, 连续执行, 多条命令, &&, ||]
errorPatterns: [not a valid statement separator, token '&&', token '||', ParserError, Unexpected token]
commandPatterns: [&&, ||]
---
- **建议**：用 `;` 分隔多条命令，需要条件判断时检查 `$LASTEXITCODE` 或 `$?`
- **不建议**：在命令里使用 Bash 风格的 `&&` 或 `||`
- **为什么**：Windows 默认 PowerShell 5.1 不支持 `&&`/`||` 链接符，会直接报语法解析错误。
