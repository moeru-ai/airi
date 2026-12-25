# Release builds

## Desktop and Steam

Each workflow builds one JavaScript bundle for its distribution. Steam and direct downloads have different purchase and update rules.
The native jobs download the bundle from the same run and check its files against `out/bundle.json`.
The direct OTA job publishes that bundle after all requested installers finish.

For a local change to packaging, run **Release Tamagotchi** with `build_only` and select the target platform.
For Steam, leave `upload_to_steam` off.
After the bundle artifact expires, rerun all jobs to rebuild it.

Both macOS targets use Apple Silicon runners. The Intel job builds the x64 backdrop with Intel Node and runs its smoke test.
Each macOS job checks the executable architecture, signature and notarization ticket.

The default desktop matrix starts one Windows job, two macOS jobs and six Linux jobs after the bundle build.
Linux pairs x64 and arm64 with three groups. One builds AppImage, deb and rpm. Pacman and Flatpak each run separately.
Each runner repeats native setup. GitHub can retry a failed group independently.
After all six jobs succeed, one job per architecture downloads the packages and merges the updater feeds.
The merged feed keeps the AppImage default and lists the four installer hashes.

## Packages and VSIX

The package workflow builds the public workspaces and their dependencies. It runs a dry run before it publishes up to three independent packages at once.
If a publish fails, rerun the workflow. It skips versions that already exist.

To inspect the extension without credentials, build both VS Code workspaces and run `pnpm -F vscode-airi run publish --package-only`.
The output is `integrations/vscode/vscode-airi/dist/airi.vsix`. Both stores receive that file.

## Mirrors and timings

Desktop and Pocket request **Mirror release to GitCode** through a repository dispatch.
The default branch must contain the mirror workflow before the first release.
Each run reads the current assets for its tag. A pending request covers uploads that finish during a sync.
If a mirror fails or times out, run it manually with the same tag.

Open **Release timings** for job durations and the longest step of each job.
The start offset includes upstream jobs and runner wait. Compare similar release types and target sets.
