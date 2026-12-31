---
id: desktop-foreground-toctou-reobserve
title: 前台变化或快照过期须重新观察
lane: desktop
priority: 95
preTurn: false
safeForUnknownOutcome: false
triggers: [前台, 焦点, 切窗口, 快照过期, foreground]
errorPatterns: [foreground_changed_toctou, stale_snapshot, foreground_mismatch, grounding_mismatch, window changed]
commandPatterns: [computer_act]
---
- **建议**：立刻重新调用 `computer_observe` 刷新当前前台窗口与控件列表，必要时先聚焦目标窗口再操作
- **不建议**：原样重复提交刚才被拒的 `computer_act` 参数
- **为什么**：检测到前台切换或快照过期后旧 grounding 已作废，不重新观察直接重试仍会被拦截。
