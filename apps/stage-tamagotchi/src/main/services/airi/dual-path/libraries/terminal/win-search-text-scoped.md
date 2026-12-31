---
id: win-search-text-scoped
title: 搜索文本限定目录和后缀
lane: terminal
priority: 85
preTurn: false
safeForUnknownOutcome: false
triggers: [搜索, 查找, 搜代码, 匹配, Select-String, rg, grep]
errorPatterns: [exit code 124, timed out, timeout, 15000ms, OutOfMemory]
commandPatterns: [Select-String, "rg ", findstr, -Recurse]
---
- **建议**：限定子目录与文件后缀并截断条数，如 `Select-String -Path '.\src\*.ts' -Pattern '关键词' | Select-Object -First 30`
- **不建议**：在根目录或整个项目树无过滤全量递归搜索
- **为什么**：不排除 `node_modules`/`.git`/构建产物会触发超时且海量输出会淹没关键匹配行。
