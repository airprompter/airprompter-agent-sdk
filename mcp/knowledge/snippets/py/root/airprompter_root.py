# app/airprompter_root.py — the one module that starts AirPrompter (the composition root).
# Your entry point calls start_airprompter() once at boot and hands `ap` to the code that needs it; tests call it
# with their own options. Nothing else in the app imports AirPrompterAgent.
import json
import os
from pathlib import Path
from typing import Any, Mapping

from airprompter_agent import AirPrompterAgent

# SDK-required: the root is pinned in source. AirPrompter's production root key; the signing keys under it are read
# from https://api.airprompter.com/roots/prod/root.json and used only if they verify against it.
PRODUCTION_ROOT = {"kty": "EC", "crv": "P-256", "x": "hYhEFO-xyNoWyt5x0BgshEmNXPN1_mzDLISlT4nTDzE", "y": "OTbj5sdj8qKiIPzCsrdD297_vlNqahPTZWGgoa9cOtE"}


def airprompter_options(env: Mapping[str, str] = os.environ) -> dict[str, Any]:
    """Start options from the environment: the local `airprompter dev` registry when AIRPROMPTER_BASE_URL is set."""
    local = env.get("AIRPROMPTER_BASE_URL")  # e.g. http://127.0.0.1:4180 while `airprompter dev ./prompts` runs
    common: dict[str, Any] = {
        "organization_id": env.get("AIRPROMPTER_ORG_ID", "org_dev"),
        "agent_id": env.get("AIRPROMPTER_AGENT_ID", "agt_dev"),
        "target": env.get("AIRPROMPTER_TARGET", "dev"),
        "api_key": env.get("AIRPROMPTER_AGENT_KEY"),  # the SDK reads no environment variable itself; never log it
    }
    if local:
        root = json.loads(Path("prompts/.airprompter-dev/root.pub.json").read_text())
        return {**common, "base_url": local, "root": {"pinned": root, "hosted_environment": "dev"}, "sync": {"root_url": f"{local}/roots/dev/root.json", "poll_seconds": 2}}
    return {**common, "root": {"pinned": PRODUCTION_ROOT}, "sync": {"mode": "resident", "poll_seconds": 30}}


def start_airprompter(**overrides: Any) -> AirPrompterAgent:
    """Starts the agent once per process. `overrides` is for tests (an offline sync mode, a temporary state_dir)."""
    return AirPrompterAgent.start(**{**airprompter_options(), **overrides})
