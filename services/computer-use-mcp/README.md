# computer-use-mcp

This package executes desktop, terminal, browser, and workflow operations for AIRI.
AIRI owns planning and the Desktop Host approval in the chat.
This package owns execution, workflow steps, trace, and the service approval mode.

Windows observation and input use the AUV runner.
Terminal launches processes.
The Desktop Host modes `ask`, `auto`, and `full` are in `apps/stage-tamagotchi/README.md`.
They do not replace `actions`, `all`, and `never` in this service.

## Current Executor Modes

- `dry-run`
  - default
  - never injects input
  - still captures best-effort local screenshots for debugging
- `auv`
  - current Windows primary backend
  - each mutation keeps the Host approval gate and a fresh target-window binding
- `auv-wayland`
  - current Linux Wayland primary backend
- `macos-local`
  - legacy local backend
  - window observation via `NSWorkspace + CGWindowList`
  - input injection via Swift + Quartz `CGEvent`
  - app open/focus via `open -a` and `activate`
- `linux-x11`
  - retained as a legacy experimental backend
  - not the current primary backend

## Read-only WebStorm navigation

This optional stdio entry point exposes two tools. It does not start Terminal, the desktop executor or the browser bridge.
The default Computer Use server and Stage Chat do not register these tools.

1. Open the project in WebStorm. Enable its local Streamable HTTP MCP server.
2. In the AIRI repository, run `pnpm -F @proj-airi/computer-use-mcp build`.
3. Configure a trusted MCP client to launch this command from `services/computer-use-mcp`:

   ```sh
   node dist/bin/webstorm.mjs --webstorm-project /home/user/project --webstorm-scope src --webstorm-port 12345
   ```

Replace the example values with the canonical project directory, its source subdirectory and the IDE port.
The connector uses the IPv4 loopback address, the path `/stream` and the `IJ_MCP_SERVER_PROJECT_PATH` header.
The port must be between 1024 and 65535. The IDE name and tool catalog do not authenticate the local process.
Use only an IDE and local files you trust. The client receives paths, identifiers, positions and hashes. It can forward them to a model.

In the AIRI desktop MCP settings, add an enabled stdio draft. Set the command to `node`.
Use the absolute path to `dist/bin/webstorm.mjs` as the first argument. Enter each flag and value as separate arguments.
Run the connection test, then discard the draft. The test lists both tools without saving the draft or querying the IDE.
If you apply the server configuration, recipes and chat history can also receive tool results.

### Search and navigation

- `coding_search_symbol` takes `{ "symbol": "formatEntry" }`. It asks WebStorm for up to eight candidates inside the source directory.
  It compares the requested name with a declaration header on disk. It skips unsupported locations.
- `coding_resolve_reference` asks WebStorm about one use of a known name. The client must already have permission to read the reference file.
  Derive the hash from the saved bytes that supplied the position. Do not guess the hash or substitute the declaration hash.
  This example builds the arguments from the first occurrence in a file with one known use:

  ```js
  import { createHash } from 'node:crypto'
  import { readFile } from 'node:fs/promises'

  const bytes = await readFile('/home/user/project/src/use.ts')
  const symbol = 'formatEntry'
  const lines = new TextDecoder().decode(bytes).split(/\r\n?|\n/)
  const index = lines.findIndex(line => line.includes(symbol))
  if (index < 0)
    throw new Error('Missing reference.')
  const args = {
    filePath: 'use.ts',
    line: index + 1,
    column: lines[index].indexOf(symbol) + 1,
    symbol,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  }
  ```

The reference tool checks the file version and identifier before the request. It checks the file again after the response.
It only returns a candidate if the saved target line contains a matching declaration name.
Paths use forward slashes relative to the source directory. Lines and UTF-16 columns start at one.

### Evidence limits

The adapter reads and returns locations only inside the source directory. WebStorm can resolve a reference outside it internally.
The search requires a local ASCII project path. Source paths use ASCII letters, digits, underscores, hyphens, dots and `@`.
Hidden paths, links and `node_modules` are excluded. Files must be UTF-8 and at most 1 MiB.
Supported extensions are `.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs` and `.cjs`.

The text check covers common named declarations with ASCII identifiers. It does not parse the program or prove the semantic relationship.
Methods, aliases, re-exports and multiline headers can lack a candidate.
The project header selects a project. The response does not prove the project identity or revision.
An unsaved buffer or an outdated index can disagree with the saved text.
A SHA-256 value identifies one saved file at read time. Before an edit, recheck the actual files.

- `candidates`: the IDE supplied locations that passed the local text checks.
- `no_candidate`: no usable match. The symbol can still exist.
- `unavailable`: the lookup or reference check failed.
- `coverage` is `partial` for incomplete or filtered results. Otherwise it is `unknown`.

## Tool Surface

The support matrix describes the tools that each backend exposes to a direct MCP client.
Stage Chat exposure follows the [Desktop Host policy](../../packages/stage-ui/README.md#mcp-tool-exposure).
The service approval rules apply separately.

- **Supported**: all tools are fully supported.
- **Partial**: some tools or features are missing or do not work on that platform.
- **Unsupported**: no tool is supported.

| Tool group | `auv` | `auv-wayland` |
| --- | --- | --- |
| [Computer observation, control, and verification](#computer-observation-control-and-verification) | ✅️ Supported | 🚧 Partial: no desktop input, window grounding, or app and title checks. |
| [Desktop observation and control](#desktop-observation-and-control) | 🚧 Partial: app activation requires an existing window. It cannot launch an app. | ⛔️ Unsupported |
| [Native accessibility](#native-accessibility) | 🚧 Partial: both tools require macOS. | ⛔️ Unsupported |
| [Display geometry](#display-geometry) | 🚧 Partial: both tools require macOS. | ⛔️ Unsupported |
| [Terminal orchestration](#terminal-orchestration) | ✅️ Supported | ✅️ Supported |
| [Interactive terminal (PTY)](#interactive-terminal-pty) | ✅️ Supported | ✅️ Supported |
| [Clipboard bridge](#clipboard-bridge) | 🚧 Partial: clipboard reads and writes have no native Windows implementation. | ⛔️ Unsupported |
| [Browser DOM bridge](#browser-dom-bridge) | ✅️ Supported | ⛔️ Unsupported |
| [Chrome interaction via CDP (Chrome DevTools Protocol)](#chrome-interaction-via-cdp-chrome-devtools-protocol) | ✅️ Supported | ✅️ Supported |
| [Chrome session management](#chrome-session-management) | 🚧 Partial: session setup uses macOS commands. | 🚧 Partial: session setup uses macOS commands. |
| [Approval and audit helpers](#approval-and-audit-helpers) | ✅️ Supported | ⛔️ Unsupported |
| [Workflow orchestration](#workflow-orchestration) | 🚧 Partial: workspace opening and validation use Finder. | ⛔️ Unsupported |
| [VS Code orchestration](#vs-code-orchestration) | 🚧 Partial: CLI discovery and opening depend on `which`, which is not a standard Windows command. | ⛔️ Unsupported |
| [Task memory](#task-memory) | ✅️ Supported | ⛔️ Unsupported |

### Computer observation, control, and verification

- `computer_observe`
- `computer_act`
- `computer_verify`

`computer_observe` can add one `Hint:` line based on the screenshot and the first 40 listed targets.
It flags missing evidence, stale targets, or separate controls with the same label and role.
The hint does not trigger another observation. Neither the hint nor its absence grants permission to act.

On Wayland, observation returns grounding text and a display screenshot when capture succeeds. It does not enumerate native windows.
When capture fails and Chrome data is unavailable, observation returns the capture error.
If the screenshot times out, observation can still return Chrome data. If the caller cancels, the service discards the observation.
Wayland has no native accessibility tree, so observation omits its staleness warning.
`includeChrome` adds page information when CDP is available. Observation does not launch Chrome.
Pass an empty `arguments` object to use the default observation options.
On backends other than Wayland, if capture fails, observation returns text without an image and keeps the last successful screenshot in the cache.
On Wayland, `screenshot_ready` is the only supported verification check. It requests a screenshot and returns PNG metadata. AUV can reuse a frame.
Wayland observation and verification allow 120 seconds by default for capture, including Portal consent. Set `COMPUTER_USE_TIMEOUT_MS` to override this deadline.

### Desktop observation and control

- `desktop_get_capabilities`
- `desktop_get_state`
- `desktop_observe_windows`
- `desktop_screenshot`
- `desktop_open_app`
- `desktop_focus_app`
- `desktop_click`
- `desktop_type_text`
- `desktop_press_keys`
- `desktop_scroll`
- `desktop_wait`

### Native accessibility

- `accessibility_snapshot`
- `accessibility_find_element`

### Display geometry

- `display_enumerate`
- `display_identify_point`

### Terminal orchestration

- `terminal_exec`
- `terminal_get_state`
- `terminal_reset_state`

### Interactive terminal (PTY)

- `pty_get_status`
- `pty_create`
- `pty_send_input`
- `pty_read_screen`
- `pty_resize`
- `pty_destroy`
- `pty_write` (alias for `pty_send_input`)

PTY sessions require `node-pty`. The tools stay in the catalog if it fails to load.

### Clipboard bridge

- `secret_read_env_value`
- `clipboard_read_text`
- `clipboard_write_text`

### Browser DOM bridge

- `browser_agent_get_status`
- `browser_agent_run`
- `browser_dom_get_bridge_status`
- `browser_dom_get_active_tab`
- `browser_dom_read_page`
- `browser_dom_find_elements`
- `browser_dom_click`
- `browser_dom_read_input_value`
- `browser_dom_set_input_value`
- `browser_dom_check_checkbox`
- `browser_dom_select_option`
- `browser_dom_wait_for_element`
- `browser_dom_get_element_attributes`
- `browser_dom_get_computed_styles`
- `browser_dom_trigger_event`

For a DOM action that changes a page, the service asks the extension to identify the target tab.
It checks that tab and sends the action to the same tab ID.
If the extension cannot identify the tab, the service refuses the action.

Before a click on an observed browser element, the service checks the tab again for DOM dispatch.
If the tab closes or its URL differs from the observed URL, run `computer_observe` again.
A page can change after the last check.

With `COMPUTER_USE_DENY_WINDOW_TITLES` set, the service rejects a missing or denied target title.
Without an extension connection, a CDP observation uses native input instead of an extension tab.
Before native input, the service checks the foreground window title again.

### Chrome interaction via CDP (Chrome DevTools Protocol)

- `browser_cdp_connect`
- `browser_cdp_status`
- `browser_cdp_accessibility_snapshot`
- `browser_cdp_collect_elements`
- `browser_cdp_screenshot`
- `browser_cdp_evaluate`
- `browser_cdp_navigate`

The tools connect to the first debuggable page at `http://localhost:9222` by default.
If Chromium uses a different port, pass `cdpUrl` on each call that connects to it.
Evaluation and navigation require `COMPUTER_USE_APPROVAL_MODE=never`, which turns off action approval for the server.
Example of running Chromium with a separate profile and a local DevTools port:

```sh
chromium --user-data-dir="$(mktemp -d)" --remote-debugging-port=9222 about:blank
```

### Chrome session management

- `desktop_ensure_chrome`

### Approval and audit helpers

The action executor writes a dispatch marker before it calls a backend.
A cancellation before backend dispatch settles the marker as a refusal.
Failures and timeouts with an unknown dispatch outcome keep their markers across a service restart.
The tool result and its audit record share the same execution outcome.
Read these markers in `desktop_get_session_trace` or `terminal_get_state`.
Restart only restores audit status.

`desktop_get_session_trace` adds `atEvent` to each entry from the current process.
Its `authorization`, `dispatch`, and `result` fields describe only that event.
For example, `not_dispatched` at the time of a request does not rule out a later dispatch.
The entry does not prove task completion or authorize a retry.

- `desktop_list_pending_actions`
- `desktop_approve_pending_action`
- `desktop_reject_pending_action`
- `desktop_get_session_trace`

### Workflow orchestration

- `workflow_open_workspace`
  - reveals a workspace in Finder and opens it in the configured IDE
- `workflow_validate_workspace`
  - opens the workspace, confirms `pwd`, inspects local changes, and runs a validation command such as `pnpm typecheck`
- `workflow_run_tests`
  - runs a test command from the workspace root
- `workflow_inspect_failure`
  - focuses the IDE and re-runs or inspects a failing command path
- `workflow_browse_and_act`
  - generic browse-and-act flow for app observation and follow-up actions
- `workflow_resume`
  - resumes a workflow that paused on `approval_required`

### VS Code orchestration

- `vscode_resolve_code_cli`
- `vscode_open_workspace`
- `vscode_open_file`
- `vscode_run_task`
- `vscode_list_problems`

### Task memory

- `task_memory_get`
- `task_memory_update`
- `task_memory_clear`

A plan, a working assumption, a failure reason, or a completion criterion can start a task without a goal.
If `newTask` is true, an update with one of these fields replaces the previous task. Empty steps do not count.

## Authorization

The Desktop Host and this service use different approval settings.
One list does not replace the other.

The Host settings are `ask`, `auto`, and `full`.
They live in the desktop app and are documented in `apps/stage-tamagotchi/README.md`.
A direct MCP client does not receive that approval.

This service reads `COMPUTER_USE_APPROVAL_MODE`:

- `actions` is the default. Mutating actions and terminal commands require approval.
- `all` requires approval for a broader set of operations.
- `never` is an explicit operator setting. It turns action approval off, including arbitrary shell commands. It does not sandbox Terminal, PTY, or CDP.

In `actions` and `all`, a caller cannot approve its own pending action or claim an approved workflow continuation.
Workflow `autoApprove` cannot weaken the server mode.
Unrestricted CDP evaluation, navigation, and delegated browser execution stay closed while the server requires approval.
`desktop_approve_pending_action` returns denied in those modes.
These restrictions are not the Desktop Host approval.

## Execution records

Each action keeps four records separate.
`modelDecision` is the tool and arguments the model selected.
`authorization` is the policy or Host decision.
`execution` records whether the operation was dispatched and delivered.
`businessVerification` records whether the application state matches the user goal.
`contextCompaction` belongs to Core Agent, not to this package.

A delivered input is not business completion.
A command exit code of 0 is not business completion.
`execution.status` of `delivered` does not set `businessVerification.status` to `verified`.
For a native `targetId` click, the execution record and the trace need a receipt from the native executor to report delivery.
If the response is lost after dispatch, `execution.status` is `unknown` and `doNotReplay` is true.
Another dispatch waits for a fresh observation.

`computer_verify` checks the foreground application, the window title, or PNG markers in a new capture.
These checks leave `businessVerification.status` at `unknown`.
`record_found` identifies an execution ID in the current session trace.
An unavailable foreground observation returns an error.

`screenshot_ready` reports metadata about the PNG header, final chunk, and dimensions. Image decoding stays unverified.
On `linux-x11`, this check leaves runner taint in place.
Use `computer_observe` to receive current screen pixels and refresh the screenshot for action preflight.

### Run the recovery demo

From the repository root, start the loopback preview:

```sh
pnpm -F @proj-airi/computer-use-mcp demo:task-recovery --preview
```

The preview uses the first language in the browser preferences.
For Simplified Chinese, select `zh-CN` or `zh-Hans`. Other languages use English.
After a language change, reload the page. This does not repeat the export.

1. Open the address printed in the terminal. Two of three drawings show verified.
2. Reconnect. The demo reads C once and leaves the export count at three.
3. Edit the C source. Its verification becomes stale.
4. End the session. No current proof remains. Press Ctrl+C to stop the preview server.

Run the command without `--preview` for the JSON trace. Compare it with [the acceptance fixture](fixtures/drawing-export-recovery.json).
Run `pnpm -F @proj-airi/computer-use-mcp check:task-recovery-preview` with Playwright Chromium installed to check the browser flow.
The browser check also drops a reconnect reply. A state refresh then shows the result without sending the action again.
If you edit C before reconnecting, the old readback becomes unavailable. A and B stay verified.

The preview uses simulated delivery receipts and private temporary SVG files. It does not control the desktop or read user documents.
Its counts and SHA-256 digests describe past reads. They do not grant permission to retry or recover a task after restart.

For a separate cross-process check with generated PDF fixtures, run:

```sh
pnpm -F @proj-airi/computer-use-mcp exec tsx src/bin/demo-pdf-recovery.ts
```

This check restarts the verifier and reads the fixed PDF slots again.

For an isolated publisher restart test, run:

```sh
pnpm -F @proj-airi/computer-use-mcp exec tsx src/bin/demo-cold-drawing-recovery.ts
```

The fixture publisher exits before a fresh process reads the exports. The reader receives only read-only handles.
The check covers source changes, damaged exports, and invalid checkpoint versions. It never exports again.
These commands do not exercise an AIRI or Electron restart.

## Execution lifecycle

Shell execution is not a sandbox.
Approval freezes argv and the spawn directory.
It does not freeze referenced scripts or their dependencies.
A Terminal command is not a persistent interactive shell.
The Terminal runner and the desktop executor are independent.
Command exit and output drain are separate lifecycle events.
If output pipes stay open after a command exits, the runner limits the wait and reports the lifecycle as `unknown`.
On POSIX, `close()` waits for the pending attempt to stop the process group.
It does not prove that every child process exited.
Cancellation does not undo side effects.
Cancellation also does not prove that dispatch never happened.
On Windows, termination covers the direct shell process.
Cleanup of descendant processes is not proven.
PTY authorization is separate from ordinary command authorization.

The desktop policy boundary is narrow:

- global screen coordinates are allowed for UI actions
- `allowApps` is not used as a hard gate for click/type/scroll
- `denyApps` still blocks sensitive foreground apps
- `COMPUTER_USE_OPENABLE_APPS` only gates `desktop_open_app` and `desktop_focus_app`
- AIRI itself is in the default deny list to avoid self-operation
- terminal commands require approval in `actions` and `all` modes
- app open/focus requires approval in `actions` and `all` modes
- click/type/press/scroll still use per-action approval

`dry-run` only describes desktop input.
The AUV backend executes through the app-owned daemon and refuses stale, placeholder, or cross-window mutation attempts.
Terminal uses its own runner and is the route for launching a process that has no existing window.

## Environment Variables

Core:

- `COMPUTER_USE_EXECUTOR`
  - `dry-run`, `auv`, `auv-wayland`, `macos-local`, or `linux-x11`
- `COMPUTER_USE_AUV_BINARY_PATH`
  - optional path override for the Windows AUV executable
- `COMPUTER_USE_AUV_STORE_ROOT`
  - defaults to `<COMPUTER_USE_SESSION_ROOT>/auv`
- `COMPUTER_USE_AUV_STARTUP_TIMEOUT_MS`, `COMPUTER_USE_AUV_SHUTDOWN_TIMEOUT_MS`
  - daemon lifecycle deadlines; defaults are 10000 ms and 5000 ms
- `COMPUTER_USE_APPROVAL_MODE`
  - `actions` (default), `all`, `never`
- `COMPUTER_USE_SESSION_ROOT`
  - local output directory for screenshots and `audit.jsonl`
- `COMPUTER_USE_TIMEOUT_MS`
- `COMPUTER_USE_DEFAULT_CAPTURE_AFTER`
- `COMPUTER_USE_MAX_OPERATIONS`
- `COMPUTER_USE_MAX_OPERATION_UNITS`
- `COMPUTER_USE_MAX_PENDING_ACTIONS`

Host control:

- `AIRI_TRUSTED_TERMINAL` and `AIRI_HOST_TERMINAL_NONCE`
  - private Terminal approval connection. It only authorizes `terminal_exec`.
- `AIRI_TRUSTED_COMPUTER_USE` and `AIRI_HOST_COMPUTER_USE_NONCE`
  - private Computer Use approval connection. It authorizes approved desktop and browser mutations without requiring Terminal control.

Desktop orchestration:

- `COMPUTER_USE_OPENABLE_APPS`
  - default `Terminal,Cursor,Google Chrome`
- `COMPUTER_USE_DENY_APPS`
  - default includes `1Password`, `Keychain`, `System Settings`, `Activity Monitor`, `AIRI`
- `COMPUTER_USE_DENY_WINDOW_TITLES`
- `COMPUTER_USE_TERMINAL_SHELL`
  - default current shell, otherwise `/bin/zsh`
- `COMPUTER_USE_ALLOWED_BOUNDS`
  - optional global coordinate clamp

Browser DOM bridge:

- `COMPUTER_USE_BROWSER_DOM_BRIDGE_ENABLED`
  - default `true`
- `COMPUTER_USE_BROWSER_DOM_BRIDGE_HOST`
  - default `127.0.0.1`
- `COMPUTER_USE_BROWSER_DOM_BRIDGE_PORT`
  - default `8765`
- `COMPUTER_USE_BROWSER_DOM_BRIDGE_TIMEOUT_MS`
  - default `10000`

Autonomous browser agent:

- `COMPUTER_USE_BROWSER_AGENT_ROOT`
  - optional override for the embedded browser-agent workspace under `src/bin/computer_use`
- `COMPUTER_USE_PYTHON`
  - optional python executable override for `browser_agent_run`; defaults to the embedded `.venv/bin/python` when present, otherwise `python3`

Legacy remote runner:

- `COMPUTER_USE_REMOTE_SSH_HOST`
- `COMPUTER_USE_REMOTE_SSH_USER`
- `COMPUTER_USE_REMOTE_SSH_PORT`
- `COMPUTER_USE_REMOTE_RUNNER_COMMAND`
- `COMPUTER_USE_REMOTE_DISPLAY_SIZE`
- `COMPUTER_USE_REMOTE_OBSERVATION_BASE_URL`
- `COMPUTER_USE_REMOTE_OBSERVATION_SERVE_PORT`
- `COMPUTER_USE_REMOTE_OBSERVATION_TOKEN`

Binary overrides:

- `COMPUTER_USE_SWIFT_BINARY`
- `COMPUTER_USE_OSASCRIPT_BINARY`
- `COMPUTER_USE_SCREENSHOT_BINARY`
- `COMPUTER_USE_OPEN_BINARY`
- `COMPUTER_USE_SSH_BINARY`
- `COMPUTER_USE_TAR_BINARY`

## Getting started

AIRI still connects through `mcp.json`.
Example Windows AUV entry:

```json
{
  "mcpServers": {
    "computer_use": {
      "command": "pnpm",
      "args": [
        "-F",
        "@proj-airi/computer-use-mcp",
        "start"
      ],
      "cwd": "/path/to/your/airi/repo",
      "env": {
        "COMPUTER_USE_EXECUTOR": "auv",
        "COMPUTER_USE_APPROVAL_MODE": "actions",
        "COMPUTER_USE_OPENABLE_APPS": "Terminal,Cursor,Google Chrome"
      }
    }
  }
}
```

The Desktop Host binds a private credential and asks the owner in its own chat.
An external MCP client does not receive that approval.
In `actions` and `all`, `desktop_approve_pending_action` still returns denied.

For browser DOM automation, `computer-use-mcp` also exposes a local WebSocket bridge that matches the user's Chrome extension bridge pattern:

1. `computer-use-mcp` listens on `ws://127.0.0.1:8765` by default
2. the unpacked browser extension background service worker connects to that socket
3. AIRI can then call `browser_dom_*` MCP tools against the active browser tab

If you override `COMPUTER_USE_BROWSER_DOM_BRIDGE_HOST` or
`COMPUTER_USE_BROWSER_DOM_BRIDGE_PORT`, mirror the same endpoint in the Chrome
extension via `chrome.storage.local.set({ browserDomBridgeHost, browserDomBridgePort })`
so the background worker reconnects to the correct socket.

Use the two surfaces differently:

- `desktop_*` for AIRI itself, native macOS apps, Electron windows, Finder, Terminal, VS Code
- `browser_dom_*` for real browser pages, cross-frame DOM reads, form filling, selector-based interaction, and iframe-heavy flows
- `browser_agent_run` for goal-driven browser tasks where AIRI should delegate the web exploration loop instead of manually hard-coding each browser step

## Development

- `pnpm -F @proj-airi/computer-use-mcp typecheck`
- `pnpm -F @proj-airi/computer-use-mcp test`
- `pnpm -F @proj-airi/computer-use-mcp smoke:stdio`
- `pnpm -F @proj-airi/computer-use-mcp smoke:macos`
- `pnpm -F @proj-airi/computer-use-mcp e2e:airi-chat`
- `pnpm -F @proj-airi/computer-use-mcp e2e:airi-discord`

Legacy remote validation remains available:

- `pnpm -F @proj-airi/computer-use-mcp bootstrap:remote`
- `pnpm -F @proj-airi/computer-use-mcp smoke:remote`

## Known limitations

- A complete real-model Agent task is not accepted evidence. Unit tests, an MCP handshake, and an HTTP 200 response do not replace that run.
- On Windows, direct-shell termination does not prove descendant-process cleanup.
- There is no accessibility-tree grounding yet.
- There is no multi-monitor orchestration policy yet.
- Global coordinates are allowed. The safety boundary is approval and audit, not strict app isolation.
- PTY support and ordinary command approval stay separate. Legacy outward terminal reroute is secondary.
