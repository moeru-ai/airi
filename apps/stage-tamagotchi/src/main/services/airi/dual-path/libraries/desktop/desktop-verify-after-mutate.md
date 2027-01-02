---
id: desktop-verify-after-mutate
title: Independently verify results after saving or submitting
lane: desktop
priority: 95
preTurn: false
safeForUnknownOutcome: true
triggers: [save, submit, send, confirm, draft]
errorPatterns: [outcome_unknown, pending_write_locked, doNotReplay, verification_mismatch, unverified]
commandPatterns: [computer_act, computer_verify]
---
- **Do**: after save/submit-style actions, call `computer_verify` or a read-only observation to confirm the persisted page state truly updated
- **Avoid**: claiming completion just because the click was delivered, or re-clicking the submit button while the state is unknown
- **Why**: a delivered click is not business success; re-clicking while the state is unknown causes duplicate submissions.
