"""The customer's own tools as an agent offers them to its model, for the check-in's ``catalog.tools``. Kept only when the
application starts with ``report_tools=True``. A tool's name, description and input names; never a value it receives or
returns. The bounds are the wire's (``heartbeat.schema.json``): what does not fit is shortened or left out, because a
check-in must never be refused over this list. The TypeScript twin is ``runtime/externalTools.ts``.

Example::

    tools = ExternalTools()
    tools.note("support", [{"name": "lookup_customer", "description": "Look up the customer.", "inputs": []}], now_ms)
    tools.list()  # [{"name": "lookup_customer", "description": "Look up the customer.", "inputs": []}]
"""

from __future__ import annotations

import json
import threading
from typing import Any, Iterable, Mapping, Optional

MAX_TOOLS = 128
MAX_NAME = 128
MAX_DESCRIPTION = 300
MAX_INPUTS = 32
MAX_INPUT_NAME = 64
#: The whole list as UTF-8 JSON: it rides on every check-in and is kept with the instance.
MAX_BYTES = 32 * 1024
MAX_AGENTS = 64
#: A tool its agent has stopped offering leaves the list after a day of that agent's calls without it. Until then a
#: middleware that picks tools per request does not make the list flicker, and a quiet night removes nothing.
FORGET_MS = 24 * 60 * 60 * 1000


def _name(value: Any, longest: int) -> Optional[str]:
    return value if isinstance(value, str) and 0 < len(value) <= longest and value.strip() == value and value.isprintable() else None


def bounded_tool(raw: Mapping[str, Any]) -> Optional[dict[str, Any]]:
    """One tool within the wire's bounds, or None without a usable name (a shortened name would name another tool)."""
    name = _name(raw.get("name"), MAX_NAME)
    if name is None:
        return None
    tool: dict[str, Any] = {"name": name}
    description = raw.get("description")
    if isinstance(description, str):
        text = "".join(c for c in " ".join(description.split()) if c.isprintable())[:MAX_DESCRIPTION].strip()
        if text:
            tool["description"] = text
    inputs = raw.get("inputs")
    if inputs is not None:
        tool["inputs"] = [given for given in dict.fromkeys(inputs) if _name(given, MAX_INPUT_NAME)][:MAX_INPUTS]
    return tool


class ExternalTools:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._agents: dict[str, dict[str, tuple[float, dict[str, Any]]]] = {}  # the agent noted last is last

    def note(self, agent: str, tools: Iterable[Mapping[str, Any]], now_ms: float) -> bool:
        """What one agent offers now. True when a name is new to that agent; a description
        that changes (some are built per request) waits for the regular check-in."""
        fresh = {tool["name"]: (now_ms, tool) for tool in map(bounded_tool, tools) if tool is not None}
        with self._lock:
            before = self._agents.pop(agent, {})
            kept = {name: held for name, held in before.items() if name not in fresh and held[0] > now_ms - FORGET_MS}
            # The newest first, so an agent whose every call brings new tools is bounded too.
            self._agents[agent] = dict(sorted({**fresh, **kept}.items(), key=lambda entry: -entry[1][0])[:MAX_TOOLS])
            while len(self._agents) > MAX_AGENTS:
                del self._agents[next(iter(self._agents))]
        return any(name not in before for name in fresh)

    def list(self) -> list[dict[str, Any]]:
        """Every agent's tools by name, within the bounds. Two agents' tools of one name read as the one seen last."""
        seen: dict[str, tuple[float, dict[str, Any]]] = {}
        with self._lock:
            for tools in self._agents.values():
                for name, held in tools.items():
                    if name not in seen or held[0] >= seen[name][0]:
                        seen[name] = held
        listed, room = [], MAX_BYTES
        for name in sorted(seen)[:MAX_TOOLS]:
            tool = seen[name][1]
            room -= len(json.dumps(tool, ensure_ascii=False, separators=(",", ":")).encode("utf-8", "replace")) + 1
            if room < 0:
                break
            listed.append(tool)
        return listed
