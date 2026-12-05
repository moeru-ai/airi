---
name: enforce-rules-for-analytics
description: Design minimal, cost-conscious product analytics events in AIRI, avoid redundant or derivable events, and get user confirmation before adding tracking. Use after finishing any new user-facing feature, or whenever you plan, add, edit, or review analytics events in `use-analytics.ts` or `packages/stage-ui/src/libs/product-signals/`.
---

# Enforce AIRI Product Analytics Rules

Product analytics providers bill by event volume. Redundant impressions and duplicate triggers raise monthly costs without improving decisions. Keep every tracking plan minimal, non-derivable, and approved by the user.

## Core Principles

- Track for decisions, not raw volume. Drop any event that does not inform a concrete product decision.
- Events cost money. Properties are free. Put context such as `trigger`, `surface`, or `client` in properties on one event instead of firing two events.
- Never fire a passive event when existing data gives the denominator. For example, use `app_loaded` or page views instead of `*_delivered` or `*_impressed`.
- Never fire two concurrent events for one user moment. For example, do not fire `announcement_opened` and `announcement_viewed` at the same instant. Fold `trigger: 'auto' | 'manual' | 'switch'` into `announcement_viewed`.
- Do not duplicate records that the backend database already stores, such as orders, check-ins, or billing writes. Add a client event only if an analysis needs anonymous pre-login joins.
- Keep payloads low-cardinality. Send only stable IDs, booleans, counts, and enums. Never send user text, URLs, emails, or private data.
- Route every event through `useAnalytics()` in `packages/stage-ui/src/composables/use-analytics.ts`. This boundary applies user consent and build switches.

## Mandatory User Confirmation Gate

Do not add new analytics events silently. After you implement a new user-facing feature, follow this sequence:

1. Check existing events in `use-analytics.ts` and existing backend tables.
2. Remove every candidate event that existing events or backend tables can derive.
3. Present a compact proposal table to the user:

| Event | Trigger | Volume tier | Why not derivable | Decision informed |
| --- | --- | --- | --- | --- |
| `<object_action>` | `<exact moment>` | `low` / `medium` / `high` | `<reason>` | `<decision>` |

4. Ask the user which events to add, or whether to add none.
5. Implement only the events that the user approves.

## Naming and Hygiene

- Name events in lowercase `snake_case` using the `object_action` format, for example `announcement_viewed` or `announcement_action_clicked`.
- Deduplicate view events per open session so polling and re-renders never emit duplicate records.
- Do not add analytics events for bug fixes, copy or style updates, or internal refactors with unchanged behavior.
- During routine audits, remove custom events that no dashboard queried in the last 90 days.

## Review Checklist

- Did the user confirm every new event in this PR?
- Can any existing event (`app_loaded`, page views) or backend table derive this metric?
- Does any user action fire two events at the same instant?
- Are all properties low-cardinality and free of user text, URLs, and private data?
- Does every event go through `useAnalytics()` with unit test coverage in `use-analytics.test.ts`?
