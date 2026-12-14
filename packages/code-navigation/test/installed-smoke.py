"""Run the installed CLI in a POSIX terminal. The source and output are synthetic."""

import argparse
import errno
import hashlib
import json
import os
from pathlib import Path
import pty
import re
import select
import subprocess
import tempfile
import time


def digest(content):
    return hashlib.sha256(content).hexdigest()


def terminal_lookup(args, env):
    master, slave = pty.openpty()
    child = subprocess.Popen(args, stdin=slave, stderr=slave, stdout=subprocess.PIPE, env=env)
    os.close(slave)
    transcript = bytearray()
    try:
        deadline = time.monotonic() + 15
        token = None
        while token is None and time.monotonic() < deadline:
            if not select.select([master], [], [], 0.2)[0]:
                continue
            try:
                transcript.extend(os.read(master, 4096))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
            token = re.search(rb"Type (inspect [0-9a-f]{8}) to use this list once:", transcript)
        assert token, transcript.decode(errors="replace")
        os.write(master, token.group(1) + b"\n")
        out, _ = child.communicate(timeout=15)
        while select.select([master], [], [], 0)[0]:
            try:
                transcript.extend(os.read(master, 4096))
            except OSError as error:
                if error.errno != errno.EIO:
                    raise
                break
        assert child.returncode == 0, transcript.decode(errors="replace")
        assert b"Unexpected outbound call" not in transcript
        return json.loads(out)
    finally:
        os.close(master)
        if child.poll() is None:
            child.kill()
            child.wait()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("binary", type=Path)
    parser.add_argument("--test-storage", required=True, type=Path)
    args = parser.parse_args()
    assert args.binary.is_absolute() and args.binary.is_file()
    assert args.test_storage.is_absolute() and args.test_storage.is_dir()
    binary = str(args.binary)
    guard = Path(__file__).with_name("offline-guard.cjs").resolve()
    with tempfile.TemporaryDirectory(prefix="airi-code-installed-", dir=args.test_storage) as temporary:
        area = Path(temporary).resolve()
        project = area / "repository"
        source = project / "src"
        source.mkdir(parents=True)
        use = b'import { exported as local } from "@scope/public"\nexport const answer = local()'
        definition = b"export function calculate() { return 7 }\n"
        (source / "use.ts").write_bytes(use)
        (source / "original.ts").write_bytes(definition)
        (source / "entry.ts").write_text('export { calculate as exported } from "./original"\n')
        files = ["entry.ts", "original.ts", "use.ts"]
        (source / "references.json").write_text(json.dumps({
            "files": files, "aliases": ["@scope/public=entry.ts"],
        }))
        env = {
            "PATH": os.environ["PATH"],
            "HOME": temporary,
            "TMPDIR": temporary,
            "TERM": "xterm",
            "NODE_OPTIONS": "--require " + json.dumps(str(guard)),
        }
        scope = ["--project", str(project), "--scope", "src", "--manifest", "references.json"]
        query = [
            "--file", "use.ts", "--line", "1",
            "--character", str(use.splitlines()[1].index(b"local")),
            "--revision", digest(use),
        ]
        preview = subprocess.run([binary, "preview", *scope], env=env, capture_output=True, check=True)
        report = json.loads(preview.stdout)
        assert report["preview"]["files"] == files
        assert "challenge" not in report
        refusal = subprocess.run(
            [binary, "lookup", *scope[:-1], "missing.json", *query],
            env=env, input=b"yes\n", capture_output=True, check=False,
        )
        assert refusal.returncode == 2 and refusal.stdout == b""
        assert b"requires a local terminal" in refusal.stderr

        old_flags = subprocess.run(
            [binary, "lookup", *scope, *query, "--diagnostics", "offline", "--scratch", temporary],
            env=env, input=b"yes\n", capture_output=True, check=False,
        )
        assert old_flags.returncode == 2 and old_flags.stdout == b""
        assert b"Use preview or lookup" in old_flags.stderr

        captured = terminal_lookup([binary, "lookup", *scope, *query], env)
        assert set(captured) == {"navigation"}
        nav = captured["navigation"]
        assert nav["status"] == "resolved" and nav["source"]["revision"] == digest(use)
        assert [(item["filePath"], item["revision"]) for item in nav["candidates"]] == [
            ("original.ts", digest(definition)),
        ]
        assert nav["source"]["range"]["start"] == {"line": 1, "character": 22}
        assert nav["candidates"][0]["range"]["start"] == {"line": 0, "character": 16}
        path_use = b'import { calculate } from "./original"'
        (source / "use.ts").write_bytes(path_use)

        def lookup_source(content, line):
            return terminal_lookup([
                binary, "lookup", *scope, "--file", "use.ts", "--line", str(line),
                "--character", str(path_use.index(b"original")), "--revision", digest(content),
            ], env)["navigation"]

        file_point = lookup_source(path_use, 0)
        start = {"line": 0, "character": 0}
        assert file_point["status"] == "resolved"
        assert file_point["candidates"] == [{
            "filePath": "original.ts", "revision": digest(definition),
            "range": {"start": start, "end": start},
        }]

        (source / "not-listed.d.ts").write_text("declare const extra: string\n")
        with_reference = b'/// <reference path="./not-listed.d.ts" />\n' + path_use
        (source / "use.ts").write_bytes(with_reference)
        missing = lookup_source(with_reference, 1)
        assert missing["status"] == "partial" and missing["candidates"] == file_point["candidates"]
        with_types = b'/// <reference types="./not-listed" />\n' + path_use
        (source / "use.ts").write_bytes(with_types)
        missing_type = lookup_source(with_types, 1)
        assert missing_type["status"] == "partial"
        assert missing_type["candidates"] == file_point["candidates"]

        namespace = b'import * as ns from "./original"\nns.calculate()'
        (source / "use.ts").write_bytes(namespace)
        bound = terminal_lookup([
            binary, "lookup", *scope, "--file", "use.ts", "--line", "1",
            "--character", "0", "--revision", digest(namespace),
        ], env)["navigation"]
        assert bound["status"] == "resolved"
        assert bound["candidates"] == [{
            "filePath": "use.ts", "revision": digest(namespace),
            "range": {
                "start": {"line": 0, "character": 12},
                "end": {"line": 0, "character": 14},
            },
        }]
        print(json.dumps({
            "preview": "paths_only", "nonTTY": "refused", "oldFlags": "refused",
            "installedBin": captured, "importFilePoint": file_point["status"],
            "unlistedPathReference": missing["status"],
            "unlistedTypeReference": missing_type["status"], "namespaceBinding": bound["status"],
        }))


if __name__ == "__main__":
    main()
