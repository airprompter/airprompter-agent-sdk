#!/usr/bin/env python3
"""One version across the distributions. A satellite pins ``airprompter-agent`` exactly while the version is a release
candidate or a 0.x (beta) version, and to the major from 1.0.0 on (``>=1.0.0,<2``), so a 1.1.0 SDK installs beside a
1.0.0 datastore. The Development Status classifier follows: ``4 - Beta`` for a candidate or a 0.x version,
``5 - Production/Stable`` from 1.0.0 on.
A version may be given in the npm form (``1.0.0-rc.0``); it equals the PEP 440 form the distributions carry
(``1.0.0rc0``).

The runnable examples (``examples/*/pyproject.toml``) pin ``airprompter-agent`` exactly too, at this version whatever it
is, and ``--set`` moves them with the distributions, so an example never names a version this commit is not.

``--set`` also moves the version in the READMEs that name it (the SDK's and each distribution's PyPI page) and, from a
final version on, drops what sits between ``<!-- release-candidate -->`` and ``<!-- /release-candidate -->``: advice
that only holds for a candidate. So a release is ``--set`` alone.

The SDK MCP server (``mcp/``, ``@airprompter/agent-sdk-mcp``) is released with the SDK on its version: ``--set`` moves
its version (and its ``npm-shrinkwrap.json``) and ``airprompter.knowledgeFor``, in npm's form; the check holds its
version to the distributions', and ``--expect`` holds both fields to the tag (``set_mcp`` / ``mcp_problems``).

Usage::

    $ python tools/version_lockstep.py             # check
    $ python tools/version_lockstep.py --expect V  # check, and V must be the version
    $ python tools/version_lockstep.py --set V     # rewrite every pyproject.toml and README to V
"""

from __future__ import annotations

import json
import re
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent / "packages"
PACKAGES = ["agent", "agent-otel", "datastore-s3", "datastore-postgres", "datastore-redis"]
DOCS = [ROOT.parent / "README.md", *(ROOT / name / "README.md" for name in PACKAGES)]
EXAMPLES = sorted((ROOT.parent.parent / "examples").glob("*/pyproject.toml"))
VERSION_LINE = re.compile(r'^version = "([^"]+)"$', re.M)
#: A dependency on one of ours: ``"airprompter-agent==1.0.0rc5"`` or ``"airprompter-agent>=1.0.0,<2"``, extras allowed.
PIN = re.compile(r'"(airprompter-agent(?:-[a-z]+)?)(\[[a-z0-9,-]+\])?(==[^"]+|>=[^",]+,<[^"]+)"')
STATUS = re.compile(r'"Development Status :: [^"]+"')
RC_BLOCK = re.compile(r"<!-- release-candidate -->.*?<!-- /release-candidate -->\n?", re.S)
NPM_PRERELEASE = re.compile(r"^(\d+\.\d+\.\d+)-(alpha|beta|rc)\.(\d+)$")
PEP440_LABEL = {"alpha": "a", "beta": "b", "rc": "rc"}


def pep440(version: str) -> str:
    """``1.0.0-rc.0`` as PEP 440 writes it, ``1.0.0rc0``; anything else unchanged."""
    match = NPM_PRERELEASE.match(version)
    return f"{match.group(1)}{PEP440_LABEL[match.group(2)]}{match.group(3)}" if match else version


def version_token(version: str) -> re.Pattern[str]:
    """``version`` as a whole token: never inside ``1.0.10``, ``11.0.0`` or ``1.0.0rc5``. A tag form (``cli/v1.0.0``)
    is not a token either; the READMEs name versions as install pins and the status line, never as tags."""
    return re.compile(rf"(?<![\w.-]){re.escape(version)}(?![\w-]|\.\d)")


def install_token(version: str) -> re.Pattern[str]:
    """``version`` where a README names the release, never a protocol mention (``protocol 0.4.8``): an install pin
    (``==V``, or ``@V`` for an npm line) or the status line (``**SDK V**``)."""
    return re.compile(r"(?:(?<===)|(?<=@)|(?<=\*\*SDK ))" + version_token(version).pattern)


def burned(version: str) -> bool:
    """A number the SDK may not take again: 0.5.x and 0.6.x (spent), and 0.4.1 or older (published before the 0.4 line)."""
    match = re.match(r"(\d+)\.(\d+)\.(\d+)", version)
    if not match:
        return False
    major, minor, patch = (int(part) for part in match.groups())
    return major == 0 and (minor < 4 or minor in (5, 6) or (minor == 4 and patch <= 1))


def is_prerelease(version: str) -> bool:
    return re.search(r"(a|b|rc|\.dev)\d+$", version) is not None


def is_beta(version: str) -> bool:
    """A 0.x version: a 0.x minor is a breaking line, so it is pinned exactly and classified Beta, like a candidate."""
    return version.startswith("0.")


def pin_for(version: str) -> str:
    """What a satellite's dependency on the agent says for ``version``."""
    return f"=={version}" if is_prerelease(version) or is_beta(version) else f">={version},<{int(version.split('.')[0]) + 1}"


def status_for(version: str) -> str:
    return '"Development Status :: 4 - Beta"' if is_prerelease(version) or is_beta(version) else '"Development Status :: 5 - Production/Stable"'


MCP = ROOT.parent.parent / "mcp"
PEP440_PRERELEASE = re.compile(r"^(\d+\.\d+\.\d+)(a|b|rc)(\d+)$")
NPM_LABEL = {"a": "alpha", "b": "beta", "rc": "rc"}


NPM_VERSION = re.compile(r"^\d+\.\d+\.\d+(?:-(?:alpha|beta|rc)\.\d+)?$")


def npm_form(version: str) -> str:
    """``1.0.0rc0`` as npm writes it, ``1.0.0-rc.0``. A version npm cannot carry the same way (``1.0.0.dev1``, a post or
    local release) is refused: the MCP server is published to npm on this version."""
    match = PEP440_PRERELEASE.match(version)
    npm = f"{match.group(1)}-{NPM_LABEL[match.group(2)]}.{match.group(3)}" if match else version
    if not NPM_VERSION.match(npm):
        raise ValueError(f"{version} has no npm form for mcp/package.json (a .devN, post or local release); use X.Y.Z or X.Y.ZrcN")
    return npm


def _write_json(path: Path, value: dict) -> None:
    path.write_text(json.dumps(value, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")


def set_mcp(version: str) -> None:
    """``--set``: the MCP server's version (and its shrinkwrap's two fields) and ``airprompter.knowledgeFor``."""
    path = MCP / "package.json"
    if not path.exists():
        return
    manifest = json.loads(path.read_text(encoding="utf-8"))
    manifest["version"] = npm_form(version)
    manifest["airprompter"] = {**manifest.get("airprompter", {}), "knowledgeFor": npm_form(version)}
    _write_json(path, manifest)
    shrinkwrap = MCP / "npm-shrinkwrap.json"
    if shrinkwrap.exists():
        lock = json.loads(shrinkwrap.read_text(encoding="utf-8"))
        lock["version"] = npm_form(version)
        if "" in lock.get("packages", {}):
            lock["packages"][""]["version"] = npm_form(version)
        _write_json(shrinkwrap, lock)


def mcp_problems(version: str | None, expected: str | None) -> list[str]:
    """The MCP server is on the distributions' version; with ``--expect``, it and ``knowledgeFor`` are on the tag's."""
    path = MCP / "package.json"
    if not path.exists() or version is None:
        return []
    manifest = json.loads(path.read_text(encoding="utf-8"))
    problems = []
    try:
        npm_form(version)
        if expected:
            npm_form(expected)
    except ValueError as error:
        return [str(error)]
    if manifest.get("version") != npm_form(version):
        problems.append(f"mcp/package.json is {manifest.get('version')}; the distributions are {version} (--set moves it)")
    knowledge_for = manifest.get("airprompter", {}).get("knowledgeFor")
    if expected and knowledge_for != npm_form(expected):
        problems.append(f"mcp/package.json's airprompter.knowledgeFor is {knowledge_for}; the tag says {expected} (--set moves it)")
    return problems


def main() -> int:
    args = sys.argv[1:]
    set_to = pep440(args[args.index("--set") + 1]) if "--set" in args else None
    expect = pep440(args[args.index("--expect") + 1]) if "--expect" in args else None
    if set_to and burned(set_to):
        print(f"version_lockstep: {set_to} is a burned number: 0.5 and 0.6 are spent and 0.4.1 and older predate the 0.4 line (CONTRIBUTING.md › Releasing). The next free line is 0.7.", file=sys.stderr)
        return 1
    if set_to and (MCP / "package.json").exists():
        try:
            npm_form(set_to)
        except ValueError as error:
            print(f"version_lockstep: {error}", file=sys.stderr)
            return 1
    if set_to:
        previous = VERSION_LINE.search((ROOT / "agent" / "pyproject.toml").read_text()).group(1)  # type: ignore[union-attr]
        for name in PACKAGES:
            path = ROOT / name / "pyproject.toml"
            text = VERSION_LINE.sub(f'version = "{set_to}"', path.read_text(), count=1)
            text = PIN.sub(lambda m: f'"{m.group(1)}{m.group(2) or ""}{pin_for(set_to)}"', text)
            text = STATUS.sub(status_for(set_to), text)
            path.write_text(text)
        for path in EXAMPLES:
            path.write_text(PIN.sub(lambda m: f'"{m.group(1)}{m.group(2) or ""}=={set_to}"', path.read_text()))
        for path in DOCS:
            text = install_token(previous).sub(set_to, path.read_text())
            if not is_prerelease(set_to):
                text = RC_BLOCK.sub("", text)
            path.write_text(text)
        set_mcp(set_to)
        print(f"version_lockstep: every distribution is {set_to}")
    problems: list[str] = []
    versions: dict[str, str] = {}
    for name in PACKAGES:
        text = (ROOT / name / "pyproject.toml").read_text()
        m = VERSION_LINE.search(text)
        if not m:
            problems.append(f"{name}: no version")
            continue
        versions[name] = m.group(1)
        for pin in PIN.finditer(text):
            if pin.group(3) != pin_for(m.group(1)):
                problems.append(f"{name} pins {pin.group(1)}{pin.group(3)}; for {m.group(1)} it is {pin_for(m.group(1))}")
        if STATUS.findall(text) != [status_for(m.group(1))]:
            problems.append(f"{name}: the classifier for {m.group(1)} is {status_for(m.group(1))}")
    distinct = set(versions.values())
    if len(distinct) != 1:
        problems.append("versions differ: " + ", ".join(f"{k}={v}" for k, v in versions.items()))
    version = next(iter(distinct)) if distinct else None
    # The repository README's status line names the protocol this tree is at, twice; protocol/VERSION is the one source
    # (the npm side checks the same line).
    readme, protocol_file = ROOT.parent.parent / "README.md", ROOT.parent.parent / "protocol" / "VERSION"
    if readme.exists() and protocol_file.exists():
        protocol = protocol_file.read_text().strip()
        status = re.search(r"\*\*protocol (\S+)\*\* \(`protocol/v(\S+)`\)", readme.read_text())
        if not status or status.group(1) != protocol or status.group(2) != protocol:
            problems.append(f"{readme}: the status line must say **protocol {protocol}** (`protocol/v{protocol}`), as protocol/VERSION does")
    # In every mode, so the release job's --expect refuses a burned number before anything is published.
    if version and burned(version):
        problems.append(f"{version} is a burned number: 0.5 and 0.6 are spent and 0.4.1 and older predate the 0.4 line (CONTRIBUTING.md › Releasing). The next free line is 0.7.")
    if expect and version != expect:
        problems.append(f"the tag says {expect}; the distributions say {version}")
    for path in EXAMPLES:
        if not PIN.search(path.read_text()):
            problems.append(f"examples/{path.parent.name} pins no airprompter-agent")
        for pin in PIN.finditer(path.read_text()):
            if version and pin.group(3) != f"=={version}":
                problems.append(f"examples/{path.parent.name} pins {pin.group(1)}{pin.group(3)}; the lockstep version is {version} (--set moves it)")
    for path in DOCS:
        text = path.read_text()
        if version and not is_prerelease(version) and RC_BLOCK.search(text):
            problems.append(f"{path}: a release-candidate block on {version}; --set drops it")
        # Named where it counts: an install pin (``==V``), never prose.
        if version and not re.search("==" + version_token(version).pattern, text):
            problems.append(f"{path} does not name {version}")
    problems.extend(mcp_problems(version, expect))
    if problems:
        for line in problems:
            print(f"version_lockstep: {line}", file=sys.stderr)
        return 1
    print(f"version_lockstep: ok ({version})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
