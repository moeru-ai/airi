---
id: win-read-large-file-slice
title: 大文件与日志分段读取
lane: terminal
priority: 85
preTurn: false
safeForUnknownOutcome: false
triggers: [日志, log, 读文件, 查看文件内容, Get-Content, 大文件]
errorPatterns: [exit code 124, timeout, truncated, OutOfMemory, too large]
commandPatterns: [Get-Content, "type ", "cat "]
---
- **建议**：用 `Get-Content -LiteralPath '...' -TotalCount 80` 或 `-Tail 80` 分段读取头尾或配合 `Select-String` 定位行号
- **不建议**：对未知大小或日志类文件直接无限制 `Get-Content` 整本输出
- **为什么**：大文件整本吐出会耗尽时间或被上下文截断，丢失真正要看的报错尾部。
