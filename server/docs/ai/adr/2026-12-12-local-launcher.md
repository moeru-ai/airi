# Local startup controller

Status: accepted

## Decision

The user confirmed the launcher mockup and the local Ollama and Russian Piper voice choices.
Run the controller on the host, bound to loopback. Keep its page available before the Docker services start.
Start services sequentially. Check readiness before advancing. Reuse existing containers without replacing their configuration.
Stop the queue on failure. A retry checks the entire chain again, including previously ready services.
Do not treat the successful exit of the storage initializer as a failure.
Download missing models into persistent caches. The host downloads the pinned Piper snapshot over HTTPS.
Copy its files and HF revision reference into the TTS volume. Container DNS is not a download dependency.
The controller keeps fixed model IDs, revision, ports, and commands. HTTP clients cannot replace them.
The page uses standalone HTML controls because shared Vue controls require the application build.
The browser imports the neutral launcher schemas directly. Those schemas contain no Node runtime imports.
Each browser checks its own provider storage before enabling the application link.
The parent accepts messages only from its iframe, with the fixed origin and current session.
A completed session permits another browser to read the profile and repeat its local check.
That check cannot change the completed host queue.
Close the verification iframe after completion to release its Pinia runtime. Run inference and speech synthesis before reporting model readiness.
The final step starts stage-web and waits for its browser to apply and verify the local provider profile.
Only development builds accept this profile, with a launcher session token and explicit local-launcher activation.
The controller rejects foreign origins and hosts. It accepts no commands, paths, or provider URLs from HTTP clients.

## Scope

Local backend, Ollama, Speaches, and stage-web. Production deployments and other Docker projects are outside this controller.
The controller starts services. It does not delete containers, volumes, or models.

## Module dependencies

```mermaid
graph TD
  Page[Launch page] --> Controller[Loopback controller]
  Controller --> Runtime[Host runtime]
  Runtime --> Docker[Docker CLI]
  Runtime --> Ollama[Ollama]
  Runtime --> Speaches[Speaches]
  Runtime --> Web[stage-web]
  Web --> Profile[Development profile bridge]
  Profile --> Stores[Provider and character stores]
  Profile --> Controller
```

## Affected files

```text
package.json
server/dev/launcher/
  src/                 Controller, runtime, and tests
  public/              Independent startup page
packages/i18n/src/local-launcher/
apps/stage-web/src/
  App.vue
  composables/local-launcher.ts
```

## Sequence

```mermaid
sequenceDiagram
  participant U as User
  participant L as Launcher
  participant D as Docker
  participant M as Models
  participant W as stage-web
  U->>L: Start
  loop One service at a time
    L->>D: Start or reuse
    L->>D: Check readiness
    D-->>L: Ready or failed
  end
  L->>M: Load models and run probes
  M-->>L: Text and audio
  L->>W: Start local development server
  L-->>U: Open profile bridge
  W->>W: Apply profile through store actions
  W->>M: Verify configured clients
  W->>L: Confirm session readiness
  L-->>U: Ready
```

## Verification

Unit tests cover ordering, readiness failure, retries, duplicate starts, lost readiness, and HTTP access restrictions.
Use the running stack to verify text generation, Russian audio synthesis, and browser profile setup.
Capture the launcher in desktop and mobile layouts. Run workspace typechecks, related tests, and repository lint.
