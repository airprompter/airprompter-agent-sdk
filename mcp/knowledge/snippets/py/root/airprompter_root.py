# app/airprompter_root.py — the one module that starts AirPrompter in production (the composition root).
# The entry calls start_airprompter() once at boot and hands `ap` to the code that needs it. Nothing else in the app
# imports AirPrompterAgent. The local `airprompter dev` loop has its own module (airprompter_dev.py) that only the dev
# entry imports, so no setting can swap this file's trust anchor.
import os
from typing import Any, Mapping

from airprompter_agent import AirPrompterAgent

# SDK-required: the root is pinned in source. AirPrompter's production root key; the signing keys under it are read
# from https://api.airprompter.com/roots/prod/root.json and used only if they verify against it.
PRODUCTION_ROOT = {"kty": "EC", "crv": "P-256", "x": "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", "y": "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE"}


def _required(overrides: Mapping[str, Any], key: str, env: Mapping[str, str], name: str) -> str:
    value = overrides.get(key) or env.get(name)
    if not value:
        raise RuntimeError(f"{name} is not set: the agent's ids and Agent key come from the AirPrompter console")
    return value


def start_airprompter(env: Mapping[str, str] = os.environ, **overrides: Any) -> AirPrompterAgent:
    """Starts the agent once per process. `overrides` is for tests (ids, an offline sync mode, a temporary state_dir)."""
    options: dict[str, Any] = {
        "organization_id": _required(overrides, "organization_id", env, "AIRPROMPTER_ORG_ID"),
        "agent_id": _required(overrides, "agent_id", env, "AIRPROMPTER_AGENT_ID"),
        "target": _required(overrides, "target", env, "AIRPROMPTER_TARGET"),
        "api_key": overrides["api_key"] if "api_key" in overrides else _required(overrides, "api_key", env, "AIRPROMPTER_AGENT_KEY"),  # never log it
        "root": {"pinned": PRODUCTION_ROOT},
        "sync": {"mode": "resident", "poll_seconds": 30},
    }
    return AirPrompterAgent.start(**{**options, **overrides})
