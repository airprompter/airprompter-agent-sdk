"""Generate protocol/vectors/heartbeat-readers.json: what a reader of heartbeats takes
from a later writer. Each document fails or passes this version's writer schema as
`writerSchema` says, and a reader accepts every one (README.md > Versioning). A case
may carry `reads`: what the reader holds afterwards, by dotted path into the request,
where a report enum's later value reads as `unknown`. Usage::

    python3 protocol/tools/gen_heartbeat_reader_vectors.py protocol/vectors/heartbeat-readers.json
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
PROTOCOL = open(os.path.join(HERE, "..", "VERSION"), encoding="utf-8").read().strip()
base = json.load(open(os.path.join(HERE, "..", "examples", "heartbeat.request.json"), encoding="utf-8"))

cases = [
    {"name": "an unknown top-level member", "document": {**base, "laterMember": {"count": 1}}, "reader": "accepted", "writerSchema": False},
    {"name": "a new refusal", "document": {**base, "refusal": "later_refusal"}, "reader": "accepted", "writerSchema": False, "reads": {"refusal": "unknown"}},
    {"name": "an unknown member in registration", "document": {**base, "registration": {**base.get("registration", {}), "laterMember": 1}}, "reader": "accepted", "writerSchema": False},
    {"name": "an unknown member in spool", "document": {**base, "spool": {**base["spool"], "laterMember": 1}}, "reader": "accepted", "writerSchema": False},
    {"name": "a later applyState", "document": {**base, "applyState": "later_state"}, "reader": "accepted", "writerSchema": False, "reads": {"applyState": "unknown"}},
    # 0.4.4 (AIR-2605): every other report enum follows the same rule, each one alone so a reader that refuses one is named.
    {"name": "a later instanceClass", "document": {**base, "instanceClass": "later_class"}, "reader": "accepted", "writerSchema": False, "reads": {"instanceClass": "unknown"}},
    {"name": "a later host.os", "document": {**base, "host": {**base["host"], "os": "later_os"}}, "reader": "accepted", "writerSchema": False, "reads": {"host.os": "unknown", "host.arch": base["host"]["arch"]}},
    {"name": "a later syncMode", "document": {**base, "syncMode": "later_mode"}, "reader": "accepted", "writerSchema": False, "reads": {"syncMode": "unknown"}},
    {"name": "a later storageProtection", "document": {**base, "storageProtection": "later_protection"}, "reader": "accepted", "writerSchema": False, "reads": {"storageProtection": "unknown"}},
    {"name": "a later applyPolicy.effective", "document": {**base, "applyPolicy": {**base["applyPolicy"], "effective": "later_policy"}}, "reader": "accepted", "writerSchema": False, "reads": {"applyPolicy.effective": "unknown", "applyPolicy.source": base["applyPolicy"]["source"]}},
    {"name": "a later applyPolicy.source", "document": {**base, "applyPolicy": {**base["applyPolicy"], "source": "later_source"}}, "reader": "accepted", "writerSchema": False, "reads": {"applyPolicy.effective": base["applyPolicy"]["effective"], "applyPolicy.source": "unknown"}},
    {"name": "a new runCounters family", "document": {**base, "runCounters": {"passthrough": {}, "experiments": {"exp-rollout-1": 3}}}, "reader": "accepted", "writerSchema": True},
    # 0.4.3: a root document the instance turned down is its own member; applyState and refusal stay about the release it serves.
    {"name": "a refused root document beside an active release", "document": {**base, "applyState": "active", "rootRefusal": {"reason": "root_rollback", "at": "2026-09-12T10:02:00.000Z"}}, "reader": "accepted", "writerSchema": True},
    {"name": "a later root refusal code", "document": {**base, "rootRefusal": {"reason": "later_root_refusal", "at": "2026-09-12T10:02:00.000Z"}}, "reader": "accepted", "writerSchema": False},
    {"name": "an unknown member in rootRefusal", "document": {**base, "rootRefusal": {"reason": "root_expired", "at": "2026-09-12T10:02:00.000Z", "laterMember": 1}}, "reader": "accepted", "writerSchema": False},
    # catalog.tools: a reader keeps what it can take and drops the rest; a list it cannot read never costs the heartbeat.
    {"name": "an unknown member in a reported tool", "document": {**base, "catalog": {**base["catalog"], "tools": [{"name": "lookup_customer", "inputs": [], "laterMember": 1}]}}, "reader": "accepted", "writerSchema": False, "reads": {"catalog.tools": [{"name": "lookup_customer", "inputs": []}]}},
    {"name": "a reported tool with no name beside a good one", "document": {**base, "catalog": {**base["catalog"], "tools": [{"description": "No name."}, {"name": "web_search"}]}}, "reader": "accepted", "writerSchema": False, "reads": {"catalog.tools": [{"name": "web_search"}]}},
    {"name": "reported tools that are not a list", "document": {**base, "catalog": {**base["catalog"], "tools": {"later": "shape"}}}, "reader": "accepted", "writerSchema": False},
    {"name": "a new sdk.name", "document": {**base, "sdk": {**base["sdk"], "name": "agent-sdk-rust"}}, "reader": "accepted", "writerSchema": True},
]

with open(sys.argv[1], "w", encoding="utf-8") as out:
    json.dump({"$comment": "Generated by protocol/tools/gen_heartbeat_reader_vectors.py. Expected answers are written there by hand. See README.md > Versioning.", "protocol": PROTOCOL, "cases": cases}, out, indent=2, ensure_ascii=False)
    out.write("\n")
print(f"{len(cases)} cases -> {sys.argv[1]}")
