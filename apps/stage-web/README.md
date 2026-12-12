<h1 align="center">アイリ VTuber</h1>

<p align="center">
  [<a href="https://airi.ayaka.io">Try it</a>]
</p>

> Heavily inspired by [Neuro-sama](https://www.youtube.com/@Neurosama)

## Performance diagnostics

Run `pnpm dev:web:https` from the repository root. Open `/devtools/performance-visualizer` and enable FPS.
The floating overlay shows the last 10 seconds of FPS history, with time and FPS axes.
The minimum, maximum, and latest values describe the visible samples. Other metrics retain their distribution charts.

Start a recording, then navigate within the app to the scene you want to measure.
Stop the recording within 60 seconds, or let it stop automatically.
Return to the visualizer to inspect the recorded FPS history. Export the recording as CSV for individual timestamps and values.

Each FPS sample is `1000 / frameIntervalMs`, from `requestAnimationFrame` callbacks.
Use these samples to locate changes in animation frame timing. They do not measure GPU presentation or native application FPS.
Keep the page in the foreground. Reloading the page clears the recording.

For device comparisons, use the same scene, model, warm-up period, and recording duration.
The development server and the visible overlay affect performance, so record these conditions with the results.

## Authentication and BFF proxy

Cloudflare Workers deployments run `apps/stage-web/src/worker/index.ts` as a stateless same-origin BFF with `VITE_AUTH_MODE=bff`.

- `/api/auth/login` and `/api/auth/callback` establish a first-party `HttpOnly` Better Auth session cookie.
- `/api/*` and `/ws/*` proxy to `UPSTREAM_API_URL` (`https://api.airi.build` by default).
- `/cloud/*` exchanges the session cookie at `POST /api/auth/session-jwt` for a short-lived Bearer JWT and proxies to `UPSTREAM_CLOUD_URL` (`https://cloud.airi.build` by default).
- Static deployments without a Worker omit `VITE_AUTH_MODE=bff` and fall back to browser OIDC PKCE (`VITE_AUTH_MODE=oidc`).

To run the BFF locally during development, start Vite with `VITE_AUTH_MODE=bff`:

```sh
VITE_AUTH_MODE=bff pnpm -F @proj-airi/stage-web dev
```

## Local launcher

The [local launcher](../../server/dev/launcher/README.md) starts the backend and local text and speech providers.
Its development iframe configures the active character and checks text generation and decoded audio.
Production builds ignore the launcher profile hook.
