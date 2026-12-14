# AIRI code navigation

A local command for references in saved JavaScript and TypeScript. It does not
register a Chat, recipe, IDE, or MCP tool.

The local package runs on Node.js 24. Install a built tarball in a local
consumer with `npm install /path/to/proj-airi-code-navigation-0.0.0.tgz`.
Linux is the verified platform for this preview.

Put a JSON list in the source directory. List the reference file and the
source files the resolver can use. The lists are sorted and contain no
duplicates. Omit aliases if you do not need them.

~~~json
{
  "files": ["app.ts", "lib/definition.ts", "lib/index.ts"],
  "aliases": ["@app/*=lib/*"]
}
~~~

~~~sh
./node_modules/.bin/airi-code preview --project /home/user/demo --scope src --manifest reference-list.json
~~~

Preview reads the list and file identities. It does not open source files,
enumerate the directory, or give approval.

For a lookup, supply the saved reference file's SHA-256 and zero-based UTF-16
position. In a local terminal, review the displayed list and type the
confirmation for that run. Prompts use standard error. The result uses standard
output as JSON, which you can redirect to a file. Standard input and standard
error must still be terminals. The confirmation does not prove identity and
cannot be used for another lookup.

~~~sh
./node_modules/.bin/airi-code lookup --project /home/user/demo --scope src --manifest reference-list.json \
  --file app.ts --line 4 --character 6 --revision <saved-reference-sha256>
~~~

The position uses decoded UTF-8 text. An initial byte order mark does not
count as a character. The SHA-256 covers the original saved bytes.

The resolver uses at most 64 listed files, 1 MiB per file, and 4 MiB total.
It does not load project configs, plugins, packages, or editor buffers. A
changed list or listed path invalidates the lookup. The index revision
identifies the selected files and compiler settings, not the whole project.
Missing context stays partial. Multiple locations stay ambiguous.

## Optional offline diagnostic

Add `--diagnostics offline --scratch /absolute/private-storage` to the lookup
to check for a final newline. The package includes alint 0.6.0, but only
loads it for this option. Create a private directory outside the project
with `mkdir -m 700 /absolute/private-storage`. The directory must be owned
by the current user. Windows does not run this check. Alint reads a private copy of the same approved saved bytes, then removes the copy.
It uses one built-in rule with no model, agent, or workspace plugins. Without
a verified run the result is `not_computed`. `no_finding` covers only the
final-newline rule.

## Local checks

With the package dependencies installed, run `npm run build` and `npm test`.
The tests use synthetic files in a temporary directory under `test/`.
To use a different location, set `AIRI_CODE_TEST_SCRATCH` to an existing
absolute directory. The runner creates and removes its own subdirectory.
For an installed binary on Linux, run
`python3 test/installed-smoke.py /absolute/path/to/airi-code --scratch /absolute/test-storage`.
