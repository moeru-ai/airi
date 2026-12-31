---
id: desktop-observe-before-act
title: 点击或输入前先观察最新快照
lane: desktop
priority: 90
preTurn: true
safeForUnknownOutcome: false
triggers: [点击, 按钮, 输入, 打字, 桌面, 窗口, 浏览器]
errorPatterns: [missing_snapshot, invalid_target, target_not_found, grounding]
commandPatterns: [computer_act]
---
- **建议**：点击或输入前先调用 `computer_observe` 获取最新窗口与控件目标，再基于该快照调用 `computer_act`
- **不建议**：凭经验盲猜坐标或复用旧轮次快照 ID 直接点击
- **为什么**：窗口位置、焦点或控件树变化后旧目标立即失效，直接点击会点错或被门禁拦截。
