# Stage Tamagotchi

The Electron desktop app runs AIRI characters, chat, voice, and desktop tools.
Shared character behavior belongs in `packages/stage-ui`. Use `stage-web` for browser-only features.

## Development

From the repository root, run `pnpm install`, then `pnpm dev:tamagotchi`.
Run `pnpm -F @proj-airi/stage-tamagotchi build` to build the app.

The root install builds shared packages and the desktop dependency graph, including the Terminal MCP service.
If you install with `--ignore-scripts`, run `pnpm build:packages` before typecheck, development, or build.
This generates the MCP package entry point and declarations. Do not copy `dist` from another worktree.

Responses SDK extensions come from the versioned patch in [`patches/README.md`](../../patches/README.md).
A fresh install applies it through `patchedDependencies`. Do not restore dependency files from another worktree.
If an installation has unexpected dependency bytes, preserve the evidence and reproduce with an isolated store and virtual store.
For example, run `pnpm install --frozen-lockfile --store-dir <empty-store> --virtual-store-dir <empty-virtual-store>`.
The root lint command runs Oxlint and ESLint. Their rule handoff is explicit, including with an external virtual store.

Desktop builds download model artifacts. They need network access and space for downloads, unpacked assets, and output.
Keep download caches and generated assets separate from frozen experiment evidence.

## Global Push to Talk

Each chat window reports the session that its composer shows. A fullscreen panel withdraws its session when another surface covers it.
On key down, the main process sends the most recently shown or changed visible chat session to the voice host.
Hidden, minimized, and closed windows do not count. When no chat shows, Stage uses its local session.
A session switch during the hold leaves the recording with the original session.

## Local model files

Sherpaw downloads remote model files into the app user data directory. The main
process serves installed files to the renderer through `airi-model`. The desktop
release bundles X-ASR through `airi-sherpaw`. Sherpaw settings control
remote downloads. The Resource Status Island shows transfer progress and errors.

## Host approval

The Desktop Host uses `ask`, `auto`, or `full` on each lane.
Ask confirms every action, except a narrow read-only command without path arguments, which runs without a dialog.
Each action in Ask shows an approval card under its tool call in the reply.
When that place is out of view, for example after the reader scrolled away, the card shows above the composer.
When no chat window has focus, a system notification opens the chat at that card.
Main sends each action to each chat window, and takes the decision only over IPC from a chat window.
The card stays out of the shared approval channel of the windows, because any page of the app origin can use it.
Auto stands in for the user until the grant expires, then the lane returns to Ask.
Full grants session-scoped execution for that lane.
A turn that a recipe card started uses Ask, unless the owner let the cards of that recipe keep the mode of the session on that lane.
The owner sets this on the edit page of the recipe, for each lane.
A card starts a turn with a report, or with a message that it sends when the owner presses it.
An approved change of the code of the recipe turns that off.
Full and Auto stand for the owner. A card can report on a timer, and its code writes the text of both.
The Auto review does not count a message that a card sent as text of the owner.
Before Auto or Full applies, the chat menu shows a note of what the mode allows.
The note carries a token. The grant with that token keeps the workspace or the app that the note names.
With Remember on, the menu skips the note of that mode on this device. Settings > MCP shows the notes again.
Terminal and Computer Use are separate lanes.
These three modes do not change the MCP service settings `actions`, `all`, and `never`.
Those settings are in `services/computer-use-mcp/README.md`.

Chat request correlation identifies the application request.
It is not permission.
Electron reads the source window from the IPC sender, not from the model payload.
The Host copies the arguments when it creates a pending action.
It consumes that approval once, before execution.
Cancellation invalidates waiting approvals for the same source, session, and turn.
A committed operation keeps its actual result.
Cancellation does not report that the operation never ran.

For `computer_act`, the chat reads the recorded tool result, so a call reads the same in a new reply and after a restart.
If the answer to an action got lost, the chat asks the owner to check the app before another action.
Delivery alone cannot confirm the task result. Desktop tools need a new call because a rerun replaces the original evidence.
Chat also blocks a turn retry if it would discard a `computer_act` call, even when the stream ended before a result arrived.
Check the app before sending a new request.

A new MCP config leaves the bundled Terminal off.
`terminalEnabled: true` starts it with the packaged Electron executable.
`APP_USER_DATA_PATH` selects the profile directory before the instance lock.

On Linux with a nonblank `WAYLAND_DISPLAY`, the bundled MCP server uses AUV Wayland automatically.
Chat can use `computer_observe` to get a full-display screenshot.
`computer_verify` with `screenshot_ready` requests a screenshot and returns PNG metadata. AUV can reuse a frame.
The portal can prompt for screen sharing. The Host allows 130 seconds for an observation or PNG verification response.
Terminal and PTY access do not depend on AUV startup or capture.
The Wayland backend does not send desktop input.

## Computer use

The desktop chat composer starts with **Use computer** on. Turn it off to send a request without desktop access.
The selection is local to the composer. A new composer starts with it on. While a request runs, its selection is locked.
Turn it off before sending messages that must not receive computer-use tools.

Only the current selection grants access, including retries and tool reruns. Historical messages do not grant access.
The selected request receives `computer_use` and `computer_use_read_image`.
The first tool accepts AUV arguments for command help.
Use `["invoke", "--help"]` and command-specific help to discover supported operations.
Native observation, screenshot reads, and history previews are currently denied without trusted observation scope and capture provenance.
Trusted window capture requires lifecycle binding at dispatch. Window titles and model-supplied targets do not grant access.
This containment does not establish admission for visual tasks. See `docs/ai/adr/2026-11-09-native-observation-admission.md`.

Electron starts a private AUV daemon with the matching AUV SDK and CLI 0.0.46 on demand, over a private Unix socket or Windows named pipe.
Each CLI call runs its command on that daemon. The CLI and the daemon both write their traces and artifacts to the same store.
It serializes commands across windows, stores artifacts under the app's user-data directory, and stops the daemon during app shutdown.
The CLI runs without a shell. Model arguments cannot change the device, endpoint, run, or storage root.
Nonzero exits retain AUV output and failure details as tool errors. A zero exit code does not prove that the intended UI change occurred.

On macOS, grant Accessibility and Screen Recording permissions to AIRI when the OS requests them.
The packaged app is its own TCC responsible process, also when a terminal or Steam starts it.
A development run uses the permissions of the terminal that starts it.
Some application actions also need Automation permission. Available commands depend on the OS and AUV backend.
Use this feature for local native applications. It does not expose a remote-device gateway or replace the separate `services/computer-use-mcp` service.

The desktop package includes the platform CLI as an optional dependency and unpacks its executable from ASAR.
Do not omit optional dependencies when building an installer. Linux musl does not have a matching CLI in this version.

### Chat and bundled MCP receipts

The Host records calls to the bundled MCP tools under `dual-path/sessions` in Electron user data.
Normal chat keeps its own model and records the proposal as `chat`. An explicit `electronDualPathStep`
uses the selected provider to choose from the supplied actions. Both routes require a registered
chat request and use the same Host approval checks. External MCP responses cannot supply trusted receipts.

Check `structuredContent.hostReceipt` for dispatch and verification separately. A completed shell command
can return `sent / unknown`. A missing dispatch reply blocks further actions in that session across
restarts. Observation remains available. A window match cannot settle the write. Recovery needs
independent business evidence tied to the original execution ID. When the ID is unavailable, the
Host keeps the result unknown.

For a read-only directory inventory, the Host can call `chat.forSession(sessionId).beginInventory(requestId, absoluteDirectories)`
before generation. The task client passes the authenticated `electronDualPathCheckInventory` call as
`checkCompletion` and uses outstanding indices to select remaining targets. The bundled tool route
accepts only `Get-ChildItem -Name` in a registered directory for that request. The Host compares
each complete Terminal listing with a fresh directory read and reports unread, changed or unavailable
targets. This checks entry names only. If the shell omits hidden entries, verification stays incomplete.
The inventory is request-local. Ordinary chat does not start an inventory automatically.

Compact summaries cover recent receipt facts within one request. The next request drops that summary
and keeps unresolved operations. Local inference can discover `services/open-model-inference/server.py`
from a workspace checkout or unpacked application resources. An explicit path takes precedence.

## Fullscreen workspace

The fullscreen workspace is an experiment, and it is off by default. It shows settings and the chat beside the character, in a workspace that covers the work area.
Turn on **Fullscreen workspace** in the experimental features of the system settings. Then choose a window mode:

- **Single window**: the main window grows over the work area and becomes the workspace.
- **Separate window**: a window of its own shows the workspace with its own view of the character. The main window stays on the desktop, above that window.

The two modes differ only in the window that hosts the workspace. Both use the same parts in `src/renderer`:

- `components/fullscreen/surfaces.ts` is the registry of the surfaces, such as settings and the chat.
- `stores/fullscreen.ts` holds the phase of the mode, the surface that shows, and the surfaces that stay mounted.
- `composables/use-fullscreen-layout.ts` holds the surface width, its drag, and the place of the character.
- `components/fullscreen/fullscreen-overlay.vue` shows the island and the surface. `fullscreen-backdrop.vue` shows the backdrop.

Each host adds only what its window needs:

- `pages/index.vue` is the page of the main window. It runs the open and close transitions, because the main window moves and grows.
- `pages/workspace.vue` is the page of the separate window. The window covers the work area from the start.
- In `src/main`, `windows/main` and `windows/workspace` answer the same fullscreen events for their windows.
- `src/main/index.ts` opens settings and the fullscreen chat where the mode says.

To add a surface, add an entry to `fullscreenSurfaces`, and add its id to `FullscreenSurfaceId` in `src/shared/eventa`.
The island then shows its button, and its panel stays mounted until the mode closes. The routes under its `prefixes` sit under the page of each host.

When the user changes the window mode, `moveFullscreen` in `src/main/windows/shared/fullscreen.ts` moves the workspace.
It packs the surfaces of the old window, closes that window through its pages, and opens the pack in the new window.
A page with unsaved changes can stop the move. A panel that holds state calls `useFullscreenCarry(surface, { collect, restore })`.
The chat carries its unsent draft this way, and settings carry the page that shows.

The view of the character in the separate window is a second render. It only renders the model, so the main window stays the one host of voice.
It does not follow speech or expressions.

## Card windows

A card of a reply can open in a window of its own. **Move to desktop** under the card opens the window. **Move to chat** closes it.

The window shows the whole card at one scale. A pull on an edge or a corner changes the scale. The corners also take the arrow keys. The card keeps the layout that it has in the chat, and the window follows the height of the card.
On native Wayland, an app cannot place its windows. There, only the right edge, the bottom edge, and the corner between them change the scale.

- `src/main/windows/card-windows` creates the windows, computes their bounds, and tells the chats which cards have a window. One hidden window stays loaded for the next card.
- `src/renderer/pages/card-window.vue` draws the card that the main process names, and reports its height and the pull of the hand.
- `src/renderer/composables/use-card-windows.ts` connects a chat to the windows. `InteractiveArea.vue` provides it to the replies.

## Dependencies

The main process bundles every package in `devDependencies`. The renderer bundles all packages.
electron-builder copies only `dependencies` and `optionalDependencies` into `app.asar`.

- Add a pure JS package to `devDependencies`, also when the main process imports it at runtime.
- Add a package to `dependencies` only when it loads a `.node` file or another binary file at runtime.

A package in `dependencies` stays external in the main bundle. electron-builder then copies it and its dependency tree into `app.asar`.

## Verification

Run the bundled tool and chat recovery checks from the repository root.

```sh
pnpm -F @proj-airi/computer-use-mcp build
pnpm -F @proj-airi/stage-tamagotchi exec vitest run src/main/services/airi/dual-path src/main/services/airi/mcp-servers src/renderer/stores/tools/mcp-receipts.test.ts
pnpm -F @proj-airi/stage-ui exec vitest run src/tools/mcp.test.ts
pnpm -F @proj-airi/computer-use-mcp test
```

Run the focused runtime tests:

```sh
pnpm -F @proj-airi/stage-tamagotchi exec vitest run src/main/services/airi/computer-use/runtime.test.ts
```

Run the tests of the fullscreen workspace:

```sh
pnpm -F @proj-airi/stage-tamagotchi exec vitest run src/renderer/stores/fullscreen.test.ts src/renderer/window-context.test.ts src/main/windows/chat/mode-switch.test.ts src/main/windows/shared/fullscreen.test.ts
```

Set `AIRI_COMPUTER_USE_LIVE=1` to include the bundled CLI/private-daemon test.
It invokes help and an invalid argument, without injecting desktop input.
For renderer verification, launch with `APP_REMOTE_DEBUG=true` and an unused `APP_REMOTE_DEBUG_PORT`, then attach `agent-browser` to the chat CDP target.

## Local WebStorm reference check

The local command asks WebStorm for a declaration at one saved JavaScript or
TypeScript position. It uses the desktop MCP client and does not register a
Chat tool. It does not change the AIRI or WebStorm configuration.

Use a trusted WebStorm MCP server on the same machine. Supply its port, the
canonical ASCII project path, and a source directory relative to that project.
Use forward slashes for relative paths. Do not run this command through a
client that forwards private paths or results.

Give the saved reference file's SHA-256, not the target file's hash. Use
zero-based UTF-16 line and character offsets. The result ranges are half-open.

```sh
pnpm -F @proj-airi/stage-tamagotchi exec tsx scripts/inspect-ide-reference.ts \
  --project /home/user/demo --scope src --port 64321 --file app.ts \
  --line 4 --character 6 --revision <saved-reference-sha256>
```

The command contacts only the loopback IDE endpoint and calls only its
read-only symbol lookup. It returns relative paths, saved byte hashes, and
name ranges. It does not return Quick Documentation or source text.

A resolved result contains one usable WebStorm candidate. Saved byte hashes
do not identify the WebStorm index or its unsaved buffers. A partial result
can contain no candidate. It does not prove that the definition is absent.
Aliases are not forced to match the target's name. The adapter does not
guess a target when WebStorm reports only an unsupported declaration or
an index error.

When WebStorm returns a saved, single-line named import alias, the command
can ask about the imported name once. Both lookups share one time limit.
It does not follow default, namespace, multiline, or ambiguous imports.

## Local TypeScript reference check

Use this separate command for a saved JavaScript or TypeScript snapshot. It
runs the installed TypeScript language service in memory. It does not start
WebStorm, add a Chat tool, or fall back to another provider.

The `@proj-airi/saved-source-navigation` resolver receives only the selected snapshots.
The command checks the file list and saved revisions.

Supply the saved reference file's SHA-256, zero-based UTF-16 position, and
each other file the service can read. With the workspace tools installed,
run this command from the desktop app directory:

```sh
node --import tsx scripts/inspect-typescript-reference.ts \
  --project /home/user/demo --scope src --file app.ts \
  --line 4 --character 6 --revision <saved-reference-sha256> \
  --include lib/index.ts --include lib/definition.ts --alias '@app/*=lib/*'
```

The source and includes are relative to the source directory. The limit is
64 files, 1 MiB per file, and 4 MiB for the snapshot. The service resolves
relative specifiers, explicit alias mappings, and ambient modules declared in
the listed files. An alias has an exact key and target, or one trailing wildcard
on each side. The service does not load
project configs, plugins, packages, or source outside the selected files.

The index revision identifies the captured bytes and compiler settings.
It does not identify an editor buffer or a complete project. An unresolved
import or triple-slash path or type reference keeps a single candidate partial.
Multiple locations stay ambiguous. A module path can point to the start of a
file with a zero-length range. If the list includes the module, a namespace
reference can point to the import in code or JSDoc.

For a list you use again, put a JSON file in the source directory. Give sorted
relative paths, including the reference file. Use sorted explicit aliases if
needed. A preview does not grant access or open source files.

~~~json
{
  "files": ["app.ts", "lib/definition.ts", "lib/index.ts"],
  "aliases": ["@app/*=lib/*"]
}
~~~

~~~sh
node --import tsx scripts/inspect-typescript-reference-list.ts preview \
  --project /home/user/demo --scope src --manifest reference-list.json
~~~

To run a lookup, replace `preview` with `lookup` and add
`--file`, `--line`, `--character`, and `--revision`. In a local terminal,
review the displayed list and type the confirmation for that run. This is a
local confirmation, not proof of identity. A changed list, directory, or
listed file invalidates it. No approval is saved.

### Local reference regression checks

With the workspace tools already installed, run the focused checks from the
desktop app directory:

```sh
node --import tsx scripts/check-local-reference.ts --scratch /absolute/test-storage
```

Choose an existing directory with an ASCII path on a drive you allow the test to write. The
command makes and cleans its own temporary subdirectory. It has no default
scratch directory, does not start an IDE, and does not run the browser test
configuration. Run it explicitly. The default Vitest and CI suites do not
include it.

The checks use the real TypeScript service on synthetic files. They exercise
the local manifest lifecycle in process. That is separate from testing
confirmation input through a terminal.
