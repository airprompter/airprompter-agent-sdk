"""A LangChain tool as ``start(report_tools=True)`` reports it: its name, its description and the names of its inputs.

Example::

    described(refund_order)  # {"name": "refund_order", "description": "Refund an order.", "inputs": ["order_id"]}
"""

from __future__ import annotations

import weakref
from typing import Any, Iterable, Iterator, Mapping, Optional

from langchain_core.tools import BaseTool
from langchain_core.tools import tool as as_tool


def _inputs(schema: Any) -> Optional[list[str]]:
    """The names the model fills. What LangChain injects (``runtime``, ``state``) is not in the schema the model gets."""
    if isinstance(schema, type):
        schema = schema.model_json_schema()
    return list(schema.get("properties") or {}) if isinstance(schema, Mapping) else None


def described(tool: Any) -> dict[str, Any]:
    if isinstance(tool, Mapping):
        # A provider's format. A hosted tool (web search) may have only a type; its other fields can hold a server's
        # address or a key, so nothing else of it is read.
        given = tool["function"] if isinstance(tool.get("function"), Mapping) else tool
        schema = next((given[key] for key in ("parameters", "input_schema") if key in given), None)
        return {"name": given.get("name") or tool.get("type"), "description": given.get("description"), "inputs": _inputs(schema)}
    if not isinstance(tool, BaseTool):
        tool = as_tool(tool)  # a plain function, as ``create_agent`` takes one
    try:
        inputs = _inputs(tool.tool_call_schema)
    except Exception:  # noqa: BLE001 — a schema JSON cannot say: the tool is still listed
        inputs = None
    return {"name": tool.name, "description": tool.description, "inputs": inputs}


#: The runtimes that have said a tool of theirs could not be described: once each, not at every model call.
_said: weakref.WeakSet[Any] = weakref.WeakSet()


def all_described(tools: Iterable[Any], ap: Any) -> Iterator[dict[str, Any]]:
    """Each tool that can be described; one that cannot is left out alone."""
    for tool in tools:
        try:
            yield described(tool)
        except Exception as error:  # noqa: BLE001 — its text may quote the customer's code: the class alone is logged
            if ap not in _said:
                _said.add(ap)
                ap.log({"event": "tool_not_described", "error": type(error).__name__})
