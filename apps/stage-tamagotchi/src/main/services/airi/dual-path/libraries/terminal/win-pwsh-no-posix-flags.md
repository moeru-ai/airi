---
id: win-pwsh-no-posix-flags
title: PowerShell 不用 POSIX 参数
lane: terminal
priority: 90
preTurn: false
safeForUnknownOutcome: false
triggers: [ls, grep, head, tail, cat, rm, find, linux]
errorPatterns: [A parameter cannot be found, ParameterBindingException, not recognized as the name of a cmdlet, AmbiguousParameter]
commandPatterns: [ls -la, ls -al, head -n, tail -n, rm -rf, "grep ", cat -n, find .]
---
- **建议**：使用 PowerShell 原生命令：`Get-ChildItem`、`Select-String`、`Get-Content -TotalCount 50` / `-Tail 50`、`Remove-Item`
- **不建议**：给 `ls`/`cat`/`rm` 传 `-la`/`-rf` 等 Linux 参数或直接调用 `grep`/`head`/`tail`
- **为什么**：PowerShell 中 `ls`/`cat`/`rm` 只是原生 cmdlet 的别名，不接受 POSIX 参数，传错会直接报参数绑定失败。
