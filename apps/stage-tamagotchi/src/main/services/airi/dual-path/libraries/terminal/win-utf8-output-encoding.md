---
id: win-utf8-output-encoding
title: 显式指定 UTF-8 编码读写中文
lane: terminal
priority: 75
preTurn: false
safeForUnknownOutcome: false
triggers: [乱码, 中文, 编码, utf8, encoding]
errorPatterns: [encoding, UnicodeEncodeError, gbk, cp936, InvalidData]
commandPatterns: [Get-Content, Set-Content, Out-File, python]
---
- **建议**：读写文本显式加 `-Encoding UTF8`，必要时先设 `[Console]::OutputEncoding = [Text.UTF8Encoding]::new()`
- **不建议**：在 PowerShell 5.1 默认代码页下直接读写或正则匹配中文内容
- **为什么**：Windows PowerShell 5.1 默认使用 ANSI/GBK，直接读写 UTF-8 中文会导致乱码或匹配失败。
