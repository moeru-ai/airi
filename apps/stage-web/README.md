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

## Model viewer page

`/model-viewer` shows one VRM or Live2D model with the stage renderers of the app. Other sites embed it in an iframe, so a model looks there as it does in AIRI.

- Use it to preview a model outside the app, for example on a market item page.
- Do not use it inside the app. The stage and the model settings page already render models.

The page mounts only the renderers. It has no router, sign-in, onboarding, or analytics.
It clears the saved view of the model at each load, so every visit starts at the app defaults.

Give the model in the query:

| Parameter | Value |
| --- | --- |
| `src` | An `https` URL of the file. The server must allow CORS. |
| `format` | `vrm`, or `live2d` for a Live2D zip |
| `background` | A hex colour painted behind the model. The default is `#f5f5f5`. |

Drive it with the Eventa window-message adapter on channel `airi:model-viewer`, with the iframe window as the target.
`src/model-viewer/protocol.ts` defines the channel and the events. A site outside this repository copies the ids.

| Command event | Effect |
| --- | --- |
| `eventa:event:model-viewer:set-background` | `{ color }` paints another colour behind the model. |
| `eventa:event:model-viewer:set-framing` | `{ framing }` is `full`, `half`, or `face`, set with the view controls of the app. |
| `eventa:event:model-viewer:play-expression` | `{ name }` plays one expression for three seconds, as a chat reply does. |
| `eventa:event:model-viewer:play-mouth-test` | Plays a silent test voice through the lip sync of the app. |

The viewer answers with `progress` (`{ ratio }`), `ready` (`{ expressions }`), `expressions`, and `failed` (`{ message }`), under the same id prefix.
A Live2D model registers its expressions after it shows, so `expressions` sends the list again when it changes.
For a VRM, the expressions are the emotions that AIRI plays while it chats. For Live2D, they are the expressions of the model.
The framings follow the size of the iframe. Give the iframe `allow="autoplay"`, because the mouth test needs a running audio context.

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

