"""Small shared helpers: base64url without padding, RFC 3339 instants, ISO formatting the way the protocol writes it,
and ``OnceLog``, a log line said once per distinct key.

Example::

    instant("2026-09-12T14:03:10.123Z")   # 1789221790123 — epoch milliseconds; an offset is honoured
    iso_ms(1_789_221_790_123)             # "2026-09-12T14:03:10.123Z"
    b64url_encode(bytes([0, 255]))        # "AP8" — no padding, URL-safe
    random_id("i-")                       # "i-YwN9yAmSX4YlvxN4": an instance id
    parse_json('{"weightBps": 5000.0}')   # {"weightBps": 5000}: a zero fraction is the integer, as JavaScript reads it
    OnceLog().first((42, "support.reply"))  # True the first time, False after
"""

from __future__ import annotations

import base64
import datetime as dt
import json
import math
import os
import re
import threading
import time
from typing import Any, Hashable, Mapping, Optional, Union

Number = Union[int, float]

_RFC3339 = re.compile(r"^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$", re.ASCII)


def b64url_encode(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def b64url_decode(text: str) -> bytes:
    padded = text + "=" * (-len(text) % 4)
    return base64.urlsafe_b64decode(padded)


_MAX_SAFE_INTEGER = 2**53 - 1


def _js_double(value: float) -> Number:
    return int(value) if value.is_integer() else value


def _js_int(value: int) -> Number:
    """An integer as a JavaScript number holds it: exact up to 2**53 - 1, else the nearest double (Infinity past them all)."""
    if -_MAX_SAFE_INTEGER <= value <= _MAX_SAFE_INTEGER:
        return value
    try:
        return _js_double(float(value))
    except OverflowError:
        return float("inf") if value > 0 else float("-inf")


def js_number(text: str) -> Number:
    """A JSON number with a fraction or an exponent, as JavaScript reads it: one with no fractional part (``5.0``,
    ``1e3``) is that integer. JavaScript has one number type and JSON Schema 2020-12 calls ``5.0`` an integer, so every
    protocol reader does: ``5.0`` is ``5`` and ``1.0`` equals ``1`` (AIR-2611, ``protocol/README.md`` › Numbers)."""
    return _js_double(float(text))


def _js_integer_literal(text: str) -> Number:
    # Past 2**53 JavaScript rounds an integer literal to a double; float() rounds the same way, and to inf past 1e308.
    return _js_int(int(text)) if len(text) <= 16 else _js_double(float(text))


def _refuse_constant(name: str) -> None:
    raise ValueError(f"{name} is not JSON")


def parse_json(text: Union[str, bytes]) -> Any:
    """JSON text as the TypeScript SDK's ``JSON.parse`` reads it: numbers as JavaScript holds them (``js_number``; an
    integer past 2**53 is the nearest double), and ``NaN``, ``Infinity`` and ``-Infinity`` refused, since they are not
    JSON. Every document from the wire, a bundle or a model goes through this, so Python never refuses what TypeScript
    accepts, accepts what it refuses, or tells apart two numbers it reads as one. Raises ``ValueError``."""
    return json.loads(text, parse_float=js_number, parse_int=_js_integer_literal, parse_constant=_refuse_constant)


def js_numbers(value: Any) -> Any:
    """An already parsed value as ``parse_json`` would have read it: each number as JavaScript holds it (5.0 is 5),
    recursively through mappings and lists. Returns the value itself when nothing changes, so it is cheap on the SDK's
    own documents; a changed mapping comes back as a dict."""
    if isinstance(value, bool):
        return value
    if isinstance(value, float):
        return _js_double(value) if math.isfinite(value) else value
    if isinstance(value, int):
        return _js_int(value)
    if isinstance(value, Mapping):
        changed = {key: js_numbers(item) for key, item in value.items()}
        return value if all(changed[key] is value[key] for key in changed) else changed
    if isinstance(value, (list, tuple)):
        items = [js_numbers(item) for item in value]
        return value if all(new is old for new, old in zip(items, value)) else (items if isinstance(value, list) else tuple(items))
    return value


def now_ms() -> int:
    return int(time.time() * 1000)


def instant(text: str) -> int:
    """An RFC 3339 timestamp as epoch milliseconds. Timestamps compare as instants, never as strings."""
    return strict_instant(text.strip())


def strict_instant(text: str) -> int:
    """``instant`` exactly as written: surrounding whitespace of any kind is invalid. A signed ``issuedAt`` is read this
    way (D39), as TypeScript's ``strictInstant`` reads it."""
    match = _RFC3339.fullmatch(text)
    if not match:
        raise ValueError(f"not an RFC 3339 timestamp: {text}")
    year, month, day, hour, minute, second = (int(match.group(i)) for i in range(1, 7))
    fraction = match.group(7) or ""
    millis = int((fraction + "000")[:3]) if fraction else 0
    base = dt.datetime(year, month, day, hour, minute, second, tzinfo=dt.timezone.utc)
    epoch = int(base.timestamp()) * 1000 + millis
    if match.group(8):
        sign = 1 if match.group(8) == "+" else -1
        offset = sign * (int(match.group(9)) * 3600 + int(match.group(10)) * 60) * 1000
        epoch -= offset
    return epoch


def iso_ms(epoch_ms: Number) -> str:
    """``2026-09-12T14:03:10.123Z`` — what ``Date#toISOString`` writes."""
    seconds, millis = divmod(int(epoch_ms), 1000)
    base = dt.datetime.fromtimestamp(seconds, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%S")
    return f"{base}.{millis:03d}Z"


def iso_seconds(epoch_ms: Number) -> str:
    """``2026-09-12T14:03:10Z`` — the spool's second-precision stamps."""
    return dt.datetime.fromtimestamp(int(epoch_ms) // 1000, tz=dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def random_id(prefix: str = "i-", nbytes: int = 12) -> str:
    return prefix + b64url_encode(os.urandom(nbytes))


def fsync_path(path: str) -> None:
    fd = os.open(path, os.O_RDWR)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def fsync_dir(path: str) -> None:
    try:
        fd = os.open(path, os.O_RDONLY)
    except OSError:
        return  # Directory fsync is best effort on platforms that refuse it.
    try:
        os.fsync(fd)
    except OSError:
        pass
    finally:
        os.close(fd)


def check_condition(if_absent: bool, if_version: Optional[str]) -> None:
    """For adapters: exactly one condition, always — an unconditional write is not part of the contract."""
    if if_absent == (if_version is not None):
        raise ValueError("put takes exactly one condition: if_absent=True or if_version=<the version read>")


class OnceLog:
    """A log line said once per distinct key, not once per run: what a host logs for a release's own fault (rules that
    overlap, 4.8.0), which every run of that release would otherwise repeat. The memory is capped, so a long-lived host
    cannot grow it without bound: at the cap it forgets everything and may say a line again. Runs on several threads
    share one, so the check and the add are one step under a lock."""

    def __init__(self, cap: int = 1024) -> None:
        self._cap = cap
        self._seen: set[Hashable] = set()
        self._lock = threading.Lock()

    def first(self, key: Hashable) -> bool:
        """True the first time this key is seen (since the memory was last cleared)."""
        with self._lock:
            if key in self._seen:
                return False
            if len(self._seen) >= self._cap:
                self._seen.clear()
            self._seen.add(key)
            return True
