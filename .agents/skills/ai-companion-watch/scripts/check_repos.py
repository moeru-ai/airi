#!/usr/bin/env python3
"""Refresh every watched companion repo and look for new ones on GitHub.

Prints JSON. Writes the same object to last-check.json.
Needs the gh CLI and network. Does not edit baseline.json.
"""

from __future__ import annotations

import json
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
BASELINE_PATH = ROOT / "baseline.json"
LAST_PATH = ROOT / "last-check.json"
LEADERS_PATH = ROOT / "leaders.md"

ROLE_LABEL = {
    "base": "база",
    "spare": "запасной",
    "offline-reference": "офлайн-эталон",
    "watch": "наблюдение",
    "adjacent": "сосед",
    "suspect": "вне рейтинга",
}

SEARCHES = (
    "topic:ai-companion",
    "topic:ai-vtuber",
    "topic:desktop-pet",
)
NEWCOMER_LIMIT = 12


def gh_json(path: str) -> dict | list | None:
    try:
        raw = subprocess.check_output(
            ["gh", "api", path],
            text=True,
            stderr=subprocess.PIPE,
        )
    except subprocess.CalledProcessError as exc:
        err = (exc.stderr or "").strip()
        if "404" in err or "Not Found" in err:
            return None
        print(err or f"gh api {path} failed", file=sys.stderr)
        raise SystemExit(exc.returncode or 1) from exc
    return json.loads(raw)


def fetch(full_name: str, role: str, note: str) -> dict:
    data = gh_json(f"repos/{full_name}")
    if not isinstance(data, dict):
        return {
            "full_name": full_name,
            "role": role,
            "note": note,
            "missing": True,
            "stars": None,
            "forks": None,
            "pushed_at": None,
            "license": None,
            "archived": None,
            "open_issues": None,
            "release": None,
            "html_url": f"https://github.com/{full_name}",
        }
    release = gh_json(f"repos/{full_name}/releases/latest")
    license_info = data.get("license") or {}
    return {
        "full_name": data["full_name"],
        "role": role,
        "note": note,
        "missing": False,
        "stars": data["stargazers_count"],
        "forks": data["forks_count"],
        "pushed_at": (data.get("pushed_at") or "")[:10],
        "license": license_info.get("spdx_id") or "none",
        "archived": bool(data.get("archived")),
        "open_issues": data.get("open_issues_count"),
        "release": None if not isinstance(release, dict) else release.get("tag_name"),
        "html_url": data.get("html_url"),
        "description": (data.get("description") or "")[:180],
    }


def signals(current: dict, previous: dict | None) -> list[str]:
    found: list[str] = []
    if current.get("missing"):
        found.append("missing")
        return found
    if current.get("archived") and not (previous or {}).get("archived"):
        found.append("archived")
    stars = current.get("stars") or 0
    forks = current.get("forks") or 0
    if stars >= 1000 and forks <= 10:
        found.append("stars look inflated")
    if previous is None:
        return found
    prev_license = previous.get("license")
    if prev_license and current.get("license") != prev_license:
        found.append(f"license {prev_license} -> {current.get('license')}")
    prev_push = previous.get("pushed_at")
    if prev_push and current.get("pushed_at") != prev_push:
        found.append(f"push {prev_push} -> {current.get('pushed_at')}")
    if previous.get("stars") is not None and current.get("stars") is not None:
        delta = current["stars"] - int(previous["stars"])
        if delta:
            found.append(f"stars {delta:+d}")
    if previous.get("forks") is not None and current.get("forks") is not None:
        delta = current["forks"] - int(previous["forks"])
        if delta:
            found.append(f"forks {delta:+d}")
    return found


def delta(current: dict, previous: dict | None, key: str) -> int | None:
    if previous is None or previous.get(key) is None or current.get(key) is None:
        return None
    return int(current[key]) - int(previous[key])


def search_newcomers(known: set[str]) -> list[dict]:
    found: dict[str, dict] = {}
    for query in SEARCHES:
        payload = gh_json(
            "search/repositories?q="
            + query
            + "&sort=stars&order=desc&per_page=20"
        )
        if not isinstance(payload, dict):
            continue
        for item in payload.get("items") or []:
            name = item.get("full_name")
            if not name or name in known or name in found:
                continue
            found[name] = {
                "full_name": name,
                "stars": item.get("stargazers_count"),
                "forks": item.get("forks_count"),
                "pushed_at": (item.get("pushed_at") or "")[:10],
                "html_url": item.get("html_url"),
                "description": (item.get("description") or "")[:180],
                "query": query,
            }
    rows = sorted(found.values(), key=lambda row: row["stars"] or 0, reverse=True)
    return rows[:NEWCOMER_LIMIT]


def fmt_num(value: int | None) -> str:
    if value is None:
        return "—"
    return f"{value:,}".replace(",", " ")


def fmt_license(value: str | None) -> str:
    if not value or value in {"NOASSERTION", "none"}:
        return "— Не подтверждена"
    if value in {"0BSD", "CC0-1.0", "Unlicense"}:
        return f"**A+ · {value}**"
    if value in {"MIT", "MIT-0", "Apache-2.0", "ISC", "BSD-2-Clause", "BSD-3-Clause", "Zlib", "BSL-1.0"}:
        return f"**A · {value}**"
    if value.startswith(("LGPL-", "MPL-", "EPL-")):
        return f"B · {value}"
    if value.startswith("GPL-"):
        return f"C · {value}"
    if value.startswith("AGPL-"):
        return f"D · {value}"
    if value.startswith("CC-"):
        return f"{value} · Creative Commons"
    return f"{value} · Без оценки"


def write_leaders(report: dict) -> None:
    rows = sorted(report["repos"], key=lambda row: row.get("stars") or 0, reverse=True)
    ranked = [row for row in rows if row.get("role") != "suspect" and not row.get("missing")]
    aside = [row for row in rows if row.get("role") == "suspect" or row.get("missing")]
    lines = [
        "# Лидеры",
        "",
        f"Снимок {report['checked_at']}. База — `{report.get('base')}`.",
        "Градация оценивает свободу повторного использования кода при распространении.",
        "",
        "**A+** — отказ от прав или минимум условий. **A** — разрешительная лицензия.",
        "**B** — слабый copyleft. **C** — сильный copyleft. **D** — сетевой copyleft.",
        "Creative Commons, особые условия и неподтверждённые лицензии показаны без буквенной оценки.",
        "Оценка относится к коду. У моделей, голосов и графики могут быть отдельные условия.",
        "",
        "| # | Роль | Проект | Звёзды | Форки | Push | Лицензия | Тип установки | Описание |",
        "|---:|---|---|---:|---:|---|---|---|---|",
    ]
    for index, row in enumerate(ranked, start=1):
        name = row["full_name"]
        url = row.get("html_url") or f"https://github.com/{name}"
        install = row.get("installation") or "Не подтверждено"
        if row.get("installation_url"):
            install = f"[{install}]({row['installation_url']})"
        license_value = row.get("license")
        if license_value in {None, "NOASSERTION", "none"}:
            license_value = row.get("license_review") or license_value
        license_label = fmt_license(license_value)
        if row.get("license_url") and license_value == row.get("license_review"):
            license_label = f"[{license_label}]({row['license_url']})"
        lines.append(
            "| {n} | {role} | [{name}]({url}) | {stars} | {forks} | {pushed} | {license} | {install} | {note} |".format(
                n=index,
                role=ROLE_LABEL.get(row.get("role"), row.get("role") or ""),
                name=name,
                url=url,
                stars=fmt_num(row.get("stars")),
                forks=fmt_num(row.get("forks")),
                pushed=row.get("pushed_at") or "—",
                license=license_label,
                install=install.replace("|", "/"),
                note=(row.get("note") or row.get("description") or "—").replace("|", "/"),
            )
        )
    if aside:
        lines.extend(["", "## Вне рейтинга", ""])
        for row in aside:
            reason = "страница не найдена" if row.get("missing") else (row.get("note") or "")
            lines.append(
                f"- `{row['full_name']}` — {fmt_num(row.get('stars'))} звёзд, {fmt_num(row.get('forks'))} форков. {reason} Установка — {row.get('installation') or 'не подтверждена'}."
            )
    newcomers = report.get("newcomers") or []
    lines.extend(["", "## Новые в последнем поиске", ""])
    if not newcomers:
        lines.append("Пусто.")
    else:
        for row in newcomers:
            lines.append(
                f"- [{row['full_name']}]({row.get('html_url')}) — {fmt_num(row.get('stars'))} звёзд. {(row.get('description') or '').strip()}"
            )
    lines.append("")
    LEADERS_PATH.write_text("\n".join(lines), encoding="utf-8")


def report_from_baseline() -> dict:
    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    repos = []
    for repo in baseline["repos"]:
        repos.append(
            {
                **repo,
                "html_url": f"https://github.com/{repo['full_name']}",
                "missing": False,
            }
        )
    return {
        "checked_at": baseline.get("taken") or "",
        "base": baseline.get("base"),
        "repos": repos,
        "newcomers": [],
    }


def main() -> None:
    baseline = json.loads(BASELINE_PATH.read_text(encoding="utf-8"))
    previous = {repo["full_name"]: repo for repo in baseline["repos"]}
    rows = []
    for repo in baseline["repos"]:
        current = fetch(repo["full_name"], repo.get("role") or "watch", repo.get("note") or "")
        for field in ("installation", "installation_url", "license_review", "license_url"):
            if field in repo:
                current[field] = repo[field]
        current["stars_delta"] = delta(current, previous.get(repo["full_name"]), "stars")
        current["forks_delta"] = delta(current, previous.get(repo["full_name"]), "forks")
        current["signals"] = signals(current, previous.get(repo["full_name"]))
        rows.append(current)
    rows.sort(key=lambda row: row["stars"] or 0, reverse=True)
    report = {
        "checked_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
        "baseline_taken": baseline.get("taken"),
        "base": baseline.get("base"),
        "repos": rows,
        "newcomers": search_newcomers({repo["full_name"] for repo in rows}),
    }
    LAST_PATH.write_text(
        json.dumps(report, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    write_leaders(report)
    json.dump(report, sys.stdout, ensure_ascii=False, indent=2)
    sys.stdout.write("\n")


if __name__ == "__main__":
    if len(sys.argv) > 1 and sys.argv[1] == "--from-baseline":
        report = report_from_baseline()
        write_leaders(report)
        print(LEADERS_PATH)
    else:
        main()
