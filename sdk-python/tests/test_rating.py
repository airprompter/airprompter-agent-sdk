"""AIR-2318: an end user's thumbs or 1 to 5 stars, sent with ``ap.feedback(run_ref, RunRating)``. TypeScript's
``test/rating.test.ts``, the same cases: thumbs and stars land on the run's window as they always have; a value out of
range, a sideways thumb or a comment writes nothing; and the text of a refused comment reaches no spool file and no
log line.
"""

from __future__ import annotations

import json
import os
import shutil
import tempfile

from airprompter_agent import RunRating
from airprompter_agent.agent import AirPrompterAgent, SyncOptions
from airprompter_agent.core._util import instant
from airprompter_agent.core.protocol.trust import public_jwk_of

from .control_plane import FakeControlPlane

SCOPE = {"organizationId": "org_1", "agentId": "agt_rating", "target": "prod"}
CANARY = "canary-7f3e-the-customer-said-something-private"


def rated(file):
    state_dir = tempfile.mkdtemp(prefix="ap-rating-")
    try:
        plane = FakeControlPlane(SCOPE)
        plane.promote([plane.slot(tag="support.reply", text="Reply politely.", model="gpt-5")])
        events: list[dict] = []
        clock = {"ms": instant("2026-11-29T14:03:10Z")}
        ap = AirPrompterAgent.start(
            organization_id="org_1",
            agent_id="agt_rating",
            target="prod",
            api_key=plane.api_key,
            base_url="https://api.test",
            state_dir=state_dir,
            root={"pinned": public_jwk_of(plane.root_key)},
            sync=SyncOptions(mode="resident", poll_seconds=3600, edge_pointer_url="https://edge.test/g/token/generation.json", root_url="https://edge.test/roots/prod/root.json"),
            transport=plane.transport(),
            now=lambda: clock["ms"],
            logger=events.append,
        )
        run = ap.open_run(subject="user-1")
        run.place("support.reply")
        run.end()
        file(ap, run.run_ref)
        clock["ms"] += 60_000
        ap.stop()
        spool_dir = os.path.join(state_dir, "airprompter", "agt_rating", "prod", "spool", "telemetry")
        text = "".join(open(os.path.join(spool_dir, name), encoding="utf-8").read() for name in os.listdir(spool_dir) if name.endswith(".ndjson"))
        windows = [row for row in (json.loads(line) for line in text.strip().split("\n") if line) if row["type"] == "window"]
        return windows, text, events
    finally:
        shutil.rmtree(state_dir, ignore_errors=True)


def outcomes_of(windows: list[dict]) -> dict:
    merged: dict = {}
    for row in windows:
        merged.update(row.get("outcomes") or {})
    return merged


def test_thumbs_and_a_rating_land_on_the_runs_window_and_raise_no_run_count():
    filed: list[bool] = []

    def file(ap, run_ref):
        thumbs: RunRating = {"thumbs": "up"}
        stars: RunRating = {"rating": 4}
        filed.extend([ap.feedback(run_ref, thumbs), ap.feedback(run_ref, stars)])

    windows, _, _ = rated(file)
    assert filed == [True, True]
    assert sum(row["count"] for row in windows) == 1, "one run, however many ratings"
    assert outcomes_of(windows) == {"thumbs": {"n": 1, "sum": 1, "sumSq": 1}, "rating": {"n": 1, "sum": 4, "sumSq": 16}}


def test_a_rating_of_6_a_sideways_thumb_and_a_half_star_are_refused_and_write_nothing():
    filed: list[bool] = []

    def file(ap, run_ref):
        filed.extend([ap.feedback(run_ref, {"rating": 6}), ap.feedback(run_ref, {"thumbs": "sideways"}), ap.feedback(run_ref, {"rating": 3.5}), ap.feedback(run_ref, rating=True)])

    windows, _, events = rated(file)
    assert filed == [False, False, False, False]
    assert outcomes_of(windows) == {}, "no outcome reached the spool"
    assert [event["rejected"] for event in events if event.get("event") == "feedback_rejected"] == [{"rating": "invalid_value"}, {"thumbs": "invalid_value"}, {"rating": "invalid_value"}, {"rating": "invalid_value"}]


def test_a_comment_is_refused_as_unknown_signal_and_its_text_reaches_no_spool_file_and_no_log_line():
    filed: list[bool] = []

    def file(ap, run_ref):
        filed.append(ap.feedback(run_ref, {"rating": 5, "comment": CANARY}))

    windows, text, events = rated(file)
    assert filed == [True], "the rating beside it is still filed"
    assert outcomes_of(windows) == {"rating": {"n": 1, "sum": 5, "sumSq": 25}}
    assert next(event["rejected"] for event in events if event.get("event") == "feedback_rejected") == {"comment": "unknown_signal"}
    assert CANARY not in text, "the spool never holds the comment"
    assert CANARY not in json.dumps(events), "no log line holds the comment"
