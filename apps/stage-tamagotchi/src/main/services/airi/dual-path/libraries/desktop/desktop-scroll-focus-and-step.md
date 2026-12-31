---
id: desktop-scroll-focus-and-step
title: 滚动前确认焦点并单步观察
lane: desktop
priority: 80
preTurn: false
safeForUnknownOutcome: false
triggers: [滚动, 翻页, 下滑, 上滑, 列表, 页面]
errorPatterns: [scroll_refused, scroll, out_of_bounds, focus]
commandPatterns: [scroll, pagedown, pageup]
---
- **建议**：先确认目标应用处于前台聚焦状态，单步滚动或按翻页键后用 `computer_observe` 确认内容变化
- **不建议**：在焦点未确认时连续盲滚多次而不观察
- **为什么**：系统滚动依赖焦点与光标位置，盲滚容易滚过目标区域或误滚其他窗口。
