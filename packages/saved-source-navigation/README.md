# Saved source navigation

Use this internal Node module to inspect a reference in saved JavaScript or TypeScript.
It does not read the file system or contact an editor.

## Usage

Import `resolveSaved` from `@proj-airi/saved-source-navigation`.
Pass the approved source snapshots, the reference snapshot, a zero-based UTF-16 position, and explicit alias paths.
Build each alias target with `inVirtualRoot`.

## Limits

The caller must check permissions, byte limits, paths, and file revisions.
A result covers only the supplied snapshots. Do not use it as evidence about unsaved buffers or an entire project.
