---
id: win-verify-before-mutate
title: 删除或修改前先核对精确目标
lane: terminal
priority: 85
preTurn: false
safeForUnknownOutcome: false
triggers: [删除, 清空, 覆盖, 移动, 重命名, Remove-Item, Move-Item]
errorPatterns: [Access to the path, PermissionDenied, blocked, refused, broad delete, policy]
commandPatterns: [Remove-Item, "del ", "rm ", Move-Item, Clear-Content]
---
- **建议**：修改或删除前先用 `Get-Item` / `Test-Path` 核对精确路径与条目数，只操作明确单个目标
- **不建议**：使用宽通配符直接 `Remove-Item -Recurse -Force` 或未核对当前目录就删文件
- **为什么**：宽范围删除既容易误伤不可逆数据，也会被安全审批策略直接拦截。
