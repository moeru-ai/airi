# Local launcher

This host controller serves the independent AIRI startup page at `http://127.0.0.1:6110`.
Use it for the local Docker backend, Ollama, Piper speech, and stage-web.
Use the deployment tools for hosted environments.

## Start

Install workspace dependencies with the repository's supported Node and pnpm versions.
Docker and the Ollama CLI must be available on the host.

From the repository root, run:

```sh
pnpm dev:local
```

Open `http://127.0.0.1:6110` and select **Start**.
The page starts one service at a time and waits for its readiness probe.
Existing containers retain their image, environment, mounts, and port bindings.
Missing backend containers use `server/docker-compose.yaml` with `--no-deps`.
The storage initializer completes successfully when its exit code is zero.

The launcher uses `qwen2.5:0.5b` and `speaches-ai/piper-ru_RU-irina-medium`, voice `irina`.
Missing models download automatically. Piper uses a pinned Hugging Face revision downloaded through host networking.
Its cache remains in the `airi-local-tts-models` Docker volume.
Ollama must permit the stage-web loopback origin. Its default local origin policy permits this origin.

The final step starts stage-web on `http://127.0.0.1:5173` with `VITE_LOCAL_LAUNCHER=true`.
A development iframe applies local providers to the active character through AIRI store actions.
It checks text generation and decodes speech audio before confirming readiness.
Each browser checks its own saved providers before enabling **Open AIRI**.
The launcher then releases the iframe. **Open AIRI** opens the configured application.
The profile changes the active character's chat and speech selections. Other character settings remain intact.

If another process owns port 5173, it must run this development build with `VITE_LOCAL_LAUNCHER=true`.
An incompatible server cannot confirm the browser step. Production builds ignore the profile hook.

## Errors and lifecycle

A failed step stops the queue. **Retry** checks the full chain again.
The controller checks completed services every ten seconds. Lost readiness invalidates the dependent steps.
If the controller disconnects, the page disables launch actions and reconnects automatically.
Closing the page does not stop the controller. Stopping the controller terminates only its Ollama and web child processes.
Docker containers, volumes, models, and previously running processes remain.

The controller accepts only fixed loopback hosts and browser origins.
Mutation routes require a fresh session token. The API accepts no commands, paths, or provider URLs.
The page shows stable operation codes instead of process output.
The controller records no analytics events.

## Checks

```sh
pnpm -F @proj-airi/local-launcher typecheck
pnpm -F @proj-airi/local-launcher test:run
```

Queue tests cover ordering, retries, duplicate starts, browser confirmation, and lost readiness.
HTTP tests cover host, origin, session, and request validation.
Host tests cover container reuse, isolated startup, initializer exit codes, and failure handling.
