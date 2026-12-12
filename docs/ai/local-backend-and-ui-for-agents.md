# Local backend and UI for agents

This note tells an agent how to run Project AIRI on one machine.

## What runs where

| Piece | How to start | URL |
| --- | --- | --- |
| Backend gateway (API + Auth) | `pnpm dev:backend` from the repo root | `http://127.0.0.1:6112` |
| Postgres | part of `server/docker-compose.yaml` | `127.0.0.1:5435` |
| Redis | part of `server/docker-compose.yaml` | `127.0.0.1:6379` |
| Local S3 (RustFS) | part of `server/docker-compose.yaml` | `127.0.0.1:6113` |
| Web UI (`stage-web`) | `pnpm -F @proj-airi/stage-web dev` | `http://127.0.0.1:5173` |

`pnpm dev:backend` builds and starts `server/docker-compose.yaml`. Caddy is the only published HTTP entry for API and Auth.

## Required local secrets

Compose loads `server/apps/api/.env` and `server/apps/api/.env.local` into both `api` and `auth`.

Copy the example file:

```sh
cp server/apps/api/.env.example server/apps/api/.env.local
```

Replace every placeholder before you start the stack. Do not commit `.env.local`.

Minimum keys for a local boot:

- `LLM_ROUTER_MASTER_KEY`: base64 of 32 random bytes
- `BETTER_AUTH_SECRET`: a long random string
- `AUTH_GOOGLE_CLIENT_ID` / `AUTH_GOOGLE_CLIENT_SECRET`
- `AUTH_GITHUB_CLIENT_ID` / `AUTH_GITHUB_CLIENT_SECRET`

Local placeholder OAuth values let Auth start. Real Google or GitHub login needs real OAuth apps.

Generate a master key:

```sh
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

## Health checks

After the stack is up:

```sh
curl -sS http://127.0.0.1:6112/readyz
```

A healthy reply looks like:

```json
{ "status": "ready", "checks": { "db": "ok", "redis": "ok" } }
```

Container healthchecks use `http://127.0.0.1:3000/readyz` inside Alpine. Do not use `http://localhost:3000` there. On Alpine, `localhost` can resolve to IPv6 and fail while the process listens on IPv4.

## UI and Sign in

`stage-web` on `:5173` is the product UI.

The **Sign in** button starts OIDC against the hosted cloud by default (`accounts.airi.build` and `api.airi.build`). It does not use the local gateway on `:6112`.

For a local chat without cloud login, open **Setup with your provider** and set a local or self-hosted model provider in Settings.

## Docker build when registry access is broken

If `docker compose` fails while Corepack or `pnpm` downloads from `registry.npmjs.org` (DNS timeouts inside the Docker bridge), use this sequence:

1. Install Node 24 and pnpm on the host.
2. Prefetch the lockfile into a host store: `pnpm fetch`.
3. Build the `api` and `auth` images with host network and that store mounted as a BuildKit context.
4. Start Compose with those local image tags and `pull_policy: never`.

Keep the host store outside `/tmp`. A reboot or tmp cleaner can delete `/tmp` stores.

## Commands an agent must run after a change

```sh
# Backend only
docker compose -f server/docker-compose.yaml ps -a
curl -sS http://127.0.0.1:6112/readyz

# UI only
curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:5173/
```

Report the exact commands and their results.
