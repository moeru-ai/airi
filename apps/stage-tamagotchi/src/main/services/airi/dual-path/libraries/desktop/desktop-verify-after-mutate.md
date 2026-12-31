---
id: desktop-verify-after-mutate
title: 保存或提交后独立核验结果
lane: desktop
priority: 95
preTurn: false
safeForUnknownOutcome: true
triggers: [保存, 提交, 发送, 确认完成, 草稿]
errorPatterns: [outcome_unknown, pending_write_locked, doNotReplay, verification_mismatch, unverified]
commandPatterns: [computer_act, computer_verify]
---
- **建议**：执行保存/提交类操作后，调用 `computer_verify` 或只读观察确认页面持久化状态真正更新
- **不建议**：仅凭点击送达就宣称已完成，或在状态未知时重复点击提交按钮
- **为什么**：点击送达不等于业务成功，状态未知时重复点击会造成重复提交。
