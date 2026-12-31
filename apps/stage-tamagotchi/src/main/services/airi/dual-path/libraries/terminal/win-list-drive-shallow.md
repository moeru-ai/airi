---
id: win-list-drive-shallow
title: 列磁盘或大目录先看顶层
lane: terminal
priority: 100
preTurn: true
safeForUnknownOutcome: false
triggers: [盘, 根目录, 目录, 文件夹, Get-ChildItem, ls, dir, 列出文件]
errorPatterns: [exit code 124, timed out, timeout, 15000ms]
commandPatterns: [-Recurse, Get-ChildItem, dir]
---
- **建议**：`Get-ChildItem -LiteralPath 'E:\' -Force`（先列顶层目录，再按需下钻或加 `-Depth 2`）
- **不建议**：对整个盘符或大目录直接加 `-Recurse`
- **为什么**：整盘递归会扫进模型权重、`.venv`、`node_modules` 等海量文件，触发 15 秒超时（exit 124）并撑爆上下文。
