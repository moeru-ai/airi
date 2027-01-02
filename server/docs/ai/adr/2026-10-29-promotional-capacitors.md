# Promotional Capacitors

Status: accepted. The requester confirmed on 2026-10-29 that an operator gives a Go or Plus subscription through a RevenueCat granted entitlement.

## Context

An operator gives a subscription by granting an entitlement in RevenueCat, for example `airi_go` or `airi_plus`.
The grant has an end date. RevenueCat lists it as a subscription with `product_id: null`, and sends a production `NON_RENEWING_PURCHASE` webhook with the store `PROMOTIONAL`.

`REVENUECAT_CAPACITORS` maps a store product to an entitlement and a quota.
The reconciliation looked the quota up by product, so a promotional subscription granted no Capacitor.
[Subscription credits](./2026-10-04-subscription-credits.md) recorded that rule when the API v2 schema started to accept a null product.
The client still unlocked the entitlement, so the user saw Go or Plus without Capacitor Flux.

## Decision

A promotional subscription grants the Capacitor of its entitlement.

- `fetchEntitlements` returns a promotional entitlement with `productId: null`. It reads no product.
- The quota is the one quota that the `REVENUECAT_CAPACITORS` products of that entitlement share.
- When those products have different quotas, or no product grants the entitlement, the grant names no Capacitor and grants none.
- The period starts at `current_period_starts_at` and ends with the active entitlement, as for a store subscription.
- A grant without an end date grants no Capacitor, because a Capacitor without an expiry is not sold.
- The latest period start wins when two Capacitors are active. A grant after a paid subscription replaces its Capacitor until the grant ends.

The webhook already reconciles every event type except `TEST`, so the grant webhook needs no change.

## Scope and non-goals

The change is in `revenuecat-subscriber.ts` and `revenuecat-subscriptions.ts`. It does not change the webhook, the wallet, the database schema, or ConfigKV.

Non-goals:

- An API route that grants or revokes. The admin API calls RevenueCat.
- A quota per grant. RevenueCat stores only the entitlement and the end date.
- A change to the account deletion check. It reads `status` and `auto_renewal_status` for every subscription, promotional ones included.

## Dependencies and affected files

```mermaid
flowchart LR
  Admin[Admin API or RevenueCat dashboard] --> RC[RevenueCat granted entitlement]
  RC --> Webhook[RevenueCat webhook]
  Webhook --> Sync[revenuecat-subscriptions.ts]
  SyncRoute["POST /revenuecat/sync"] --> Sync
  Sync --> Reader[revenuecat-subscriber.ts]
  Sync --> Config[ConfigKV REVENUECAT_CAPACITORS]
  Reader --> RCAPI[RevenueCat API v2]
  Sync --> Billing[BillingService.syncCapacitor]
```

```text
server/
  apps/api/README.md
  apps/api/src/services/adapters/revenuecat-subscriber.ts
  apps/api/src/services/adapters/revenuecat-subscriber.test.ts
  apps/api/src/services/adapters/revenuecat-subscriptions.ts
  apps/api/src/services/adapters/revenuecat-subscriptions.test.ts
  docs/ai/adr/2026-10-04-subscription-credits.md
  docs/ai/adr/2026-10-29-promotional-capacitors.md
```

## Sequence

```mermaid
sequenceDiagram
  participant Operator
  participant RC as RevenueCat
  participant API
  participant DB as Postgres
  Operator->>RC: Grant airi_plus until a date
  RC->>API: NON_RENEWING_PURCHASE webhook
  API->>RC: GET /v2 subscriptions and active entitlements
  RC-->>API: Subscription with product_id null and entitlement airi_plus
  API->>API: Find the one quota of the airi_plus products
  alt One quota
    API->>DB: syncCapacitor with the quota and the grant period
  else Different quotas or no product
    API->>DB: syncCapacitor with no Capacitor
  end
```

## Test plan

- `revenuecat-subscriber.test.ts`: a promotional subscription returns its entitlement with a null product and reads no product.
- `revenuecat-subscriptions.test.ts`: a promotional entitlement syncs the quota of its products; a later grant replaces a paid Capacitor; two products with one quota sync it; products with different quotas sync nothing; an entitlement without a product syncs nothing.
- Manual: grant a sandbox test account an entitlement in RevenueCat and read its wallet through the admin dashboard.

## Amendment 2026-12-14: store products outside the map

Status: accepted. The requester confirmed on 2026-12-14 that a plan grants its quota for every product of the plan.

A plan has more store products than the map lists, for example yearly, web, and replaced versions.
A subscriber of an unmapped product got the entitlement but no Capacitor, so the Capacitor never refilled.

- A store product in `REVENUECAT_CAPACITORS` keeps its own quota, if it grants the entitlement.
- A store product outside the map uses the plan quota, the same rule as a promotional grant.
- The map still decides what the purchase page lists. The client lists only mapped one-month products.
- The admin API applies the same rule when it reports the Capacitor of a subscription.

Tests: `revenuecat-subscriptions.test.ts` syncs the plan quota for an unmapped product, syncs nothing when the plan has different quotas, and ignores a mapped product of another entitlement.

## Amendment 2026-12-16: decouple plan quotas from store products (`CAPACITOR_PLAN_QUOTAS`)

Status: accepted. The requester confirmed on 2026-12-16 that plan quotas and store product listings should be separated so RevenueCat owns product-to-entitlement membership while ConfigKV owns only entitlement quotas.

- New ConfigKV key `CAPACITOR_PLAN_QUOTAS` maps each entitlement lookup key directly to its positive whole-number Capacitor Flux quota (for example `{"airi_go":100,"airi_plus":250}`).
- When `CAPACITOR_PLAN_QUOTAS` is non-empty, reconciliation reads `CAPACITOR_PLAN_QUOTAS[entitlementId]` directly regardless of store product ID (including promotional-only plans with no store products).
- `GET /api/v1/revenuecat/catalog` and `GET /api/v1/revenuecat/capacitors` join active RevenueCat entitlements' attached products (fetched from RevenueCat API v2 with a 60s in-memory cache) with `CAPACITOR_PLAN_QUOTAS`, preserving the existing client response contract while removing manual product ID mapping.
- When `CAPACITOR_PLAN_QUOTAS` is unset or empty, the server falls back to legacy `REVENUECAT_CAPACITORS` for zero-downtime rollout. Removal condition: delete the `REVENUECAT_CAPACITORS` fallback, `capacitorQuota()`, and its ConfigKV schema once production ConfigKV has migrated to `CAPACITOR_PLAN_QUOTAS` and `REVENUECAT_CAPACITORS` is removed.
