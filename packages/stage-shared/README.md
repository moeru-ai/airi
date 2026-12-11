# `@proj-airi/stage-shared`

Shared contracts and runtime-neutral helpers for AIRI stage applications and UI packages.

## Use this package

Use this package when a type or behavior must cross stage application boundaries without depending on Electron, browser-only code, or a feature UI package.

The `plugin-host` entrypoint owns the serializable Plugin Host snapshots exchanged between the Electron main process and shared renderer code:

```ts
import type { PluginHostDebugSnapshot } from '@proj-airi/stage-shared/plugin-host'
```

The `model-assets` entrypoint owns model file manifests, download status, and
the storage adapter contract. Use a platform adapter to store and open files.
It does not own a recognizer or Worker.

The `speaker-model` entrypoint pins the CAM++ speaker embedding pack. The renderer and the Electron main process both read it:

```ts
import { speakerModel } from '@proj-airi/stage-shared/speaker-model'
```

The `request-timeout` entrypoint fails a fetch when the response headers do not arrive in time. Renderer requests to the AIRI API use it through `authedFetch`. The Electron main process uses it directly:

```ts
import { DEFAULT_RESPONSE_TIMEOUT_MS, fetchWithResponseTimeout } from '@proj-airi/stage-shared/request-timeout'
```

The root entrypoint owns the store rules of a build and the deployment of a running app. Read the store through `isFluxPurchaseDisabled()` and the other helpers, never through `VITE_DISTRIBUTION`:

```ts
import { getAppDeployment, isFluxPurchaseDisabled } from '@proj-airi/stage-shared'
```

The [distribution ADR](../../docs/ai/adr/2026-12-08-distribution-and-deployment.md) gives the rules.

## Do not use this package

Keep Electron IPC definitions in the Electron application. Keep UI state and actions in `@proj-airi/stage-ui`. Keep Extension runtime and manifest behavior in `@proj-airi/plugin-sdk`.

Do not add application startup, persistence, or platform-specific side effects here.
