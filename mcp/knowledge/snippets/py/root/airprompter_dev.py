# app/airprompter_dev.py — the local loop's composition root: the same agent on the `airprompter dev ./prompts`
# registry. Only the dev entry imports this module; production code never does.
import json
from pathlib import Path
from typing import Any

from airprompter_agent import AirPrompterAgent

REGISTRY = "http://127.0.0.1:4180"  # `airprompter dev ./prompts --port 4180`


def start_dev_airprompter(**overrides: Any) -> AirPrompterAgent:
    # The registry's own root, found from this file (not the working directory): prompts/ sits beside app/.
    root = json.loads((Path(__file__).resolve().parent.parent / "prompts" / ".airprompter-dev" / "root.pub.json").read_text())
    options: dict[str, Any] = {
        "organization_id": "org_dev",
        "agent_id": "agt_dev",
        "target": "dev",
        "api_key": "apa_dev_local",  # the local registry's fixed dev key, not a secret
        "base_url": REGISTRY,
        "root": {"pinned": root, "hosted_environment": "dev"},
        "sync": {"root_url": f"{REGISTRY}/roots/dev/root.json", "poll_seconds": 2},
    }
    ap = AirPrompterAgent.start(**{**options, **overrides})
    ap.sync_now()  # take the newest saved version before the first request
    return ap
