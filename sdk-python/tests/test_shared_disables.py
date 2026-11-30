"""AIR-2632: the shared disable record in the customer's own datastore. Parity with
``sdk-typescript/test/sharedDisables.test.ts``: the puller writes ``disables.json`` (the signed manifest of a release it
verified and could not carry), forward only; every runtime re-verifies it against its own pinned root and scope and
applies its disables only, above what it has staged; the record is never deleted to lift. A datastore that cannot be
read leaves the last verified release serving; ``require_at_boot`` is the opt-in to refuse."""

from __future__ import annotations

import shutil
import tempfile

import httpx
import pytest

from airprompter_agent.agent import AgentStartError, AirPrompterAgent
from airprompter_agent.core.protocol.trust import public_jwk_of
from airprompter_agent.sync import DisablesRecord, resolve_hydration
from airprompter_agent.sync.store.datastore_records import datastore_keys

from .control_plane import transport_of
from .test_datastore import GLOBAL, KW, _setup, puller
from .test_refused_disables import disable, is_disabled, promote_without_payloads, release


def _no_network(request: httpx.Request) -> httpx.Response:
    raise httpx.ConnectError("runtimes never reach the control plane", request=request)


@pytest.fixture
def state_dir():
    path = tempfile.mkdtemp(prefix="ap-shared-disables-")
    yield path
    shutil.rmtree(path, ignore_errors=True)


def _boot(plane, key, store, state_dir, events=None, **datastore):
    return AirPrompterAgent.start(**KW, state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)}, transport=transport_of(_no_network), distribution_key=key, datastore={"store": store, **datastore}, **({"logger": events.append} if events is not None else {}))


def test_a_release_the_puller_cannot_carry_disables_fleet_wide_and_is_never_deleted(state_dir):
    plane, fleet, key, datastore = _setup()
    pull = puller(plane, datastore, fleet.public_raw)
    plane.promote(release(plane, 1))
    assert pull().status == "ok"
    restore = promote_without_payloads(plane, 2, [disable("support.reply")])
    refused = pull()
    assert refused.status == "refused" and refused.disables_shared is True
    assert datastore.disables(GLOBAL).generation == 2
    assert datastore.generations(GLOBAL) == [1], "no row for a release that could not be carried"

    events: list = []
    ap = _boot(plane, key, datastore, state_dir, events)
    try:
        assert ap.generation == 1, "the last verified release serves"
        assert is_disabled(ap, "support.reply"), "the shared disable reached a host that never saw generation 2"
        assert ap.prompt("support.triage").render().text == "Triage v1."
        assert any(e.get("event") == "datastore_disables_applied" and e.get("generation") == 2 for e in events), events

        restore()
        assert pull().status == "ok"
        ap.hydrate()
        assert ap.generation == 2 and is_disabled(ap, "support.reply")
        plane.promote(release(plane, 3), directives=[])
        assert pull().status == "ok"
        ap.hydrate()
        assert ap.generation == 3
        assert ap.prompt("support.reply").render().text == "Reply v3."
        assert datastore.disables(GLOBAL).generation == 2, "never deleted to lift"
    finally:
        ap.stop()


def test_only_a_refused_manifest_with_a_disable_is_shared_and_the_record_only_moves_forward():
    plane, fleet, _key, datastore = _setup()
    pull = puller(plane, datastore, fleet.public_raw)
    plane.promote(release(plane, 1))
    pull()
    promote_without_payloads(plane, 2, [])
    assert pull().status == "refused"
    assert datastore.disables(GLOBAL) is None, "nothing to disable, nothing written"

    promote_without_payloads(plane, 3, [disable("support.reply")])
    pull()
    three = datastore.disables(GLOBAL)
    assert three.generation == 3

    def at(generation: int) -> DisablesRecord:
        return DisablesRecord(generation=generation, manifest={**three.manifest, "payload": {**three.manifest["payload"], "generation": generation}}, recorded_at=three.recorded_at)

    datastore.put_disables(GLOBAL, at(2))
    assert datastore.disables(GLOBAL).generation == 3
    path = datastore_keys("airprompter/", GLOBAL).disables
    newer = '{"format":2,"generation":9,"kind":"disables"}'
    assert datastore.kv.put(path, newer, if_version=datastore.kv.get(path).version)
    datastore.put_disables(GLOBAL, at(4))
    assert datastore.kv.get(path).value == newer, "a record a newer writer wrote is left alone"
    plan = resolve_hydration(datastore, GLOBAL)
    assert plan.row.generation == 1 and plan.disables is None
    assert "format 2" in (plan.disables_unreadable or "")


def test_a_record_that_does_not_verify_is_ignored_and_logged(state_dir):
    plane, fleet, key, datastore = _setup()
    pull = puller(plane, datastore, fleet.public_raw)
    plane.promote(release(plane, 1))
    pull()
    promote_without_payloads(plane, 2, [disable("support.reply")])
    pull()
    record = datastore.disables(GLOBAL)
    tampered = {**record.manifest, "payload": {**record.manifest["payload"], "directives": [disable("support.reply"), disable("support.triage")]}}
    datastore.kv.delete(datastore_keys("airprompter/", GLOBAL).disables)
    datastore.put_disables(GLOBAL, DisablesRecord(generation=2, manifest=tampered, recorded_at=record.recorded_at))

    events: list = []
    ap = _boot(plane, key, datastore, state_dir, events)
    try:
        assert ap.generation == 1
        assert ap.prompt("support.reply").render().text == "Reply v1."
        assert ap.prompt("support.triage").render().text == "Triage v1."
        assert any(e.get("event") == "datastore_disables_rejected" and e.get("generation") == 2 for e in events), events
    finally:
        ap.stop()


class _Down:
    def __getattr__(self, name):
        def fail(*_args, **_kwargs):
            raise ConnectionError("connection refused")

        return fail


def test_a_datastore_down_at_start_serves_what_is_held_and_require_at_boot_refuses(state_dir):
    plane, fleet, key, datastore = _setup()
    plane.promote(release(plane, 1))
    puller(plane, datastore, fleet.public_raw)()
    _boot(plane, key, datastore, state_dir).stop()
    again = _boot(plane, key, _Down(), state_dir)
    try:
        assert again.generation == 1
        assert again.status().datastore["last_outcome"] == "unavailable"
    finally:
        again.stop()
    with pytest.raises(AgentStartError) as refused:
        _boot(plane, key, _Down(), state_dir, require_at_boot=True)
    assert refused.value.code == "datastore_unavailable"


class _NoDisables:
    def __init__(self, inner):
        self._inner = inner

    def disables(self, key):
        raise PermissionError("access denied: disables.json")

    def __getattr__(self, name):
        return getattr(self._inner, name)


def test_require_at_boot_refuses_on_an_unreadable_record_and_persisted_disables_survive_a_double_outage(state_dir):
    plane, fleet, key, datastore = _setup()
    pull = puller(plane, datastore, fleet.public_raw)
    plane.promote(release(plane, 1))
    pull()
    promote_without_payloads(plane, 2, [disable("support.reply")])
    pull()
    with pytest.raises(AgentStartError) as refused:
        _boot(plane, key, _NoDisables(datastore), state_dir, require_at_boot=True)
    assert refused.value.code == "datastore_unavailable" and "access denied" in str(refused.value)
    events: list = []
    lenient = _boot(plane, key, _NoDisables(datastore), state_dir, events)
    assert lenient.generation == 1
    assert any(e.get("event") == "datastore_disables_unreadable" for e in events)
    lenient.stop()

    def boot(store):
        return AirPrompterAgent.start(**KW, state_dir=state_dir, root={"pinned": public_jwk_of(plane.root_key)}, transport=transport_of(_no_network), distribution_key=key, datastore={"store": store}, persist_refused_disables=True)

    first = boot(datastore)
    assert is_disabled(first, "support.reply")
    first.stop()
    again = boot(_Down())
    try:
        assert again.generation == 1 and again.status().datastore["last_outcome"] == "unavailable"
        assert is_disabled(again, "support.reply"), "the shared disable held across the restart"
    finally:
        again.stop()
