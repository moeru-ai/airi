# One distribution value per build, and a deployment read at runtime

Status: accepted

## Context

Release builds used to differ by several build switches: `VITE_DISABLE_FLUX_PURCHASE`, `VITE_DISABLE_CUSTOM_PROVIDERS`, `VITE_ENABLE_ANALYTICS`, and `VITE_REVENUECAT_WEB_KEY`. Each release workflow had to set the right mix. A local dev build had none of them, so it hid the subscription and could not show what users see.

Other apps keep the store of a build apart from the platform and from the server. Telegram ships the same Android app through Google Play and its website, and only the payment path differs. Android channel packages, for example Meituan Walle, write one channel id into the package. Firefox partner builds carry one `distribution.id`.

## Decision

A build sets at most one value: `VITE_DISTRIBUTION`.

| Value | Builds | Rules in code |
| --- | --- | --- |
| `direct` (default) | Web, desktop from the website, Android APK, self-built builds | None |
| `steam` | Desktop on Steam | No Flux or Capacitor checkout, because Steam allows only Steam Wallet purchases. No custom providers. |

`DISTRIBUTION_CAPABILITIES` in `packages/stage-shared/src/distribution.ts` holds one row of capabilities for each store. A new store adds one row. Pages call `isFluxPurchaseDisabled()`, `isCustomProvidersDisabled()`, and `isCapacitorAvailable()`. They never read the variable or the store name.

The platform (web, desktop, mobile) comes from the runtime, as before.

The RevenueCat Web Billing key is public, so the code holds it as `REVENUECAT_WEB_KEY`.

### Deployment

`getAppDeployment()` decides the deployment at runtime. Analytics reports it as `app_deployment`:

| Deployment | Rule |
| --- | --- |
| `development` | A Vite dev build, or a build whose API server is the AIRI staging server |
| `hosted` | A web page on a domain that the AIRI team hosts, or an installed app that talks to the hosted API server |
| `self-hosted` | Every other build or web page |

The deployment is a report dimension. It does not decide whether product events are sent:

| Concern | Rule |
| --- | --- |
| Product events | Sent by every build except a local Vite dev build. A web page outside the hosted domains, for example a self-hosted or staging page, reports a placeholder origin in place of its own domain. |
| Error reports | Not sent by a local Vite dev build, a self-hosted deployment, or a web page outside the hosted domains, because the reports carry page addresses and server errors |
| Auth UI events | Sent only by `hosted`, because the auth UI reports its real page address |

Every product event carries `app_distribution` and `app_deployment`. The user switch in Settings still turns product events and error reports off.

## Consequences

- A release workflow sets only `VITE_DISTRIBUTION`, and only for Steam.
- Steam builds now send product events and error reports, so reports can separate Steam users.
- A desktop build from a manual `build_only` run counts as hosted and sends product events.
- A new store adds one value and one capability row in `distribution.ts`.
- Cloud feature flags stay the tool for rollout. A store rule is not a flag, because it must hold offline and a Cloud mistake must not break it.
