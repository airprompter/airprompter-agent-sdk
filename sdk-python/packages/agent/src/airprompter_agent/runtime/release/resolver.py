"""The runtime over a verified release (S10): which slot a subject gets, under which arm — the signed ramp plan walked
on this host's clock (S9), or only as far as the newest rollout hold allows (0.4.2), a disabled arm's share handed to the control, a disabled agent or slot refused — and the
rendered text with its run reference. Pure over a ``LoadedRelease``: the slot store, a daemon, and a bundle the
customer loaded all look the same from here, and nothing here touches a file, a socket or a clock it was not handed.

The lease, the spool's refusal rows and the daemon's contact are the facade's (``airprompter_agent``): this class
says *what* would be refused and why; the facade decides what to record.

Example::

    resolver = ReleaseResolver(release=reader.current(), run_ref_key=run_ref_key, agent_id="agt_1", target="prod", instance_id="host-1", now_ms=clock.now_ms)
    outcome = resolver.resolve("support.reply", subject="user-42")   # the arm is sticky per subject; the ramp is read on now_ms
    # subjectKey "run" splits by run instead: the split's value is hashed, whatever subject is passed
    resolver.resolve("support.reply", subject="user-42", split=RunSplit(conversation_id or run_id))
    if not outcome.ok:
        record(outcome.reason)                                       # "disabled" | "no_slot" — the facade writes the refusal row
    rendered = resolver.render(outcome.slot, {"customer_name": "Ada"})   # .text, .model, .run_ref, .inference
    flow = resolver.workflow(resolver.resolve("onboarding.flow").slot)   # steps in ordinal order, each with its own run_ref
"""

from __future__ import annotations

import secrets
from dataclasses import dataclass, field
from typing import Any, Callable, Iterable, Mapping, Optional, Sequence

from airprompter_agent.core import arm_for_bucket, assign_arm, effective_arms, frozen_experiment, ordered_steps, servable_experiments, servable_pins, servable_slots
from airprompter_agent.core import HeldRampStep, HoldObservation, held_ramp_step
from airprompter_agent.core import matches_audience, captured_audience_ids
from airprompter_agent.core import SealedSegments, SegmentMembership, measure_segments, read_segments, run_audience_ids
from airprompter_agent.core import SegmentIndexEntry, segment_attribute_index
from airprompter_agent.core import DEFAULT_VARIANT, resolve_variant
from airprompter_agent.core import slot_hashes
from airprompter_agent.core import minute_of
from airprompter_agent.core import LoadedRelease, ReleaseSlot
from airprompter_agent.core import RunRefFacts, mint_run_ref, new_run_id
from airprompter_agent.core import render_template


@dataclass(frozen=True)
class RunSplit:
    """What a ``subjectKey: "run"`` experiment splits by (assignment-hash.md › Split by run). ``value``: the
    conversation id the run's opener named, else the run id; outside a run, the one the call named, else a fresh id. ``named`` is set by a
    run: True when it named a conversation id, False when it named none (``on_run_split_unnamed`` is called); None, no
    run supplied the split and nothing is said. ``recorded``: what the run's resume references recorded for the slot, at
    most one per experiment (``arm``, ``bucket`` and ``experimentId`` are read): the one the experiment in force wrote wins
    over hashing ``value`` again."""

    value: str
    named: Optional[bool] = None
    recorded: Sequence[Mapping[str, Any]] = ()


def new_subject() -> str:
    """An absent subject is a fresh id per call: hashing the instance would split instances, not users."""
    return secrets.token_hex(16)


def copy_inference(inference: Optional[Mapping[str, Any]]) -> Optional[dict[str, Any]]:
    """A plain copy of an inference block (stop sequences included; serialisable, picklable): what is handed out, and
    what each holder keeps, so no two holders share one mutable object and nothing the runtime holds can be edited."""
    if inference is None:
        return None
    return {key: (list(value) if key == "stopSequences" and value is not None else value) for key, value in inference.items()}


@dataclass(frozen=True)
class Rendered:
    text: str
    model: str
    version_id: str
    artifact_id: str
    arm: str
    generation: int
    run_ref: str
    tag: str
    #: How the model is called for this slot, as the version declared it: the wrappers apply it.
    inference: Optional[Mapping[str, Any]] = None
    audience_ids: Optional[tuple[str, ...]] = None
    run_minute: Optional[str] = None
    #: 0.4.4: the variant rule this render served; None for the slot's own pin. Local only: never in a row or the reference.
    variant_id: Optional[str] = None
    #: Internal (the LiteLLM adapter reads it; in no promise): rendered inside an open run, so ``run_ref`` is that run's.
    _run_bound: bool = field(default=False, repr=False, compare=False)


@dataclass(frozen=True)
class WorkflowStep:
    step_id: str
    ordinal: int
    version_id: str
    artifact_id: str
    text: str
    run_ref: str
    #: How the model is called for this step, as its prompt version declared it: the wrappers apply it.
    inference: Optional[Mapping[str, Any]] = None
    #: The workflow's pinned model (every step runs on it); the settings above are for it.
    model: Optional[str] = None
    audience_ids: Optional[tuple[str, ...]] = None
    run_minute: Optional[str] = None
    #: True when the workflow was resolved inside an open run: a call measured later for this step belongs to that run,
    #: although ``run_ref`` (each step keeps its own) does not name it.
    _run_bound: bool = field(default=False, repr=False, compare=False)


@dataclass(frozen=True)
class Workflow:
    model: str
    arm: str
    steps: list[WorkflowStep]
    variables: list[Mapping[str, Any]]


@dataclass(frozen=True)
class Disabled:
    agent: bool = False
    slots: list[str] = field(default_factory=list)
    #: S16: arm names disabled per experiment id.
    arms_by_experiment: dict[str, list[str]] = field(default_factory=dict)

    def arms_for(self, experiment_id: Any) -> set[str]:
        """S16: the arms disabled for one experiment."""
        return set(self.arms_by_experiment.get(experiment_id, [])) if isinstance(experiment_id, str) else set()

    def as_dict(self) -> dict[str, Any]:
        """The heartbeat's shape: agent / slots / arms, every disabled arm name flattened."""
        return {"agent": self.agent, "slots": list(self.slots), "arms": [arm for arms in self.arms_by_experiment.values() for arm in arms]}


@dataclass(frozen=True)
class ResolveOutcome:
    """``ok`` with the slot, or a refusal as data: ``reason`` is "disabled" or "no_slot"; ``tag`` is None when the whole
    agent is disabled."""

    ok: bool
    slot: Optional[ReleaseSlot] = None
    reason: Optional[str] = None
    tag: Optional[str] = None


def disabled_from(directives: Sequence[Mapping[str, Any]]) -> Disabled:
    """What ``disable`` directives say, as data. An arm-scoped disable always names its experiment (M15)."""
    slots: list[str] = []
    arms_by_experiment: dict[str, list[str]] = {}
    agent = False
    for directive in directives:
        if directive.get("kind") != "disable":
            continue
        if directive.get("scope") == "agent":
            agent = True
        elif directive.get("scope") == "arm":
            if directive.get("arm") and isinstance(directive.get("experimentId"), str):
                arms_by_experiment.setdefault(directive["experimentId"], []).append(str(directive["arm"]))
        elif directive.get("tag"):
            slots.append(str(directive["tag"]))
    return Disabled(agent=agent, slots=slots, arms_by_experiment=arms_by_experiment)


def _entry(*, tag: str, artifact_id: str, version_id: str, model: str, arm: str, bucket: Optional[int], run_minute: str, audience_ids: Optional[Sequence[str]], experiment_id: Optional[str] = None) -> dict[str, Any]:
    """One run reference entry, in the key order the TypeScript SDK writes, so a token is the same bytes in both."""
    return {"tag": tag, "artifactId": artifact_id, "versionId": version_id, "model": model, "arm": arm, "bucket": bucket, "runMinute": run_minute, **({"audienceIds": list(audience_ids)} if audience_ids is not None else {}), **({"experimentId": experiment_id} if experiment_id else {})}


@dataclass(frozen=True)
class AudienceReleaseSlot(ReleaseSlot):
    audience_ids: Optional[tuple[str, ...]] = None
    run_minute: Optional[str] = None
    #: 0.4.4: the variant rule that chose ``slot``; None when the slot serves its own pin (``"default"``).
    variant_id: Optional[str] = None
    #: 0.4.8: that rule's segment combination, sorted ``aud_`` ids; None with ``variant_id``, or when the rule names none.
    served_segments: Optional[tuple[str, ...]] = None
    #: The ``subjectKey: "run"`` experiment that placed the slot or sat it out; None under every other kind. It rides the
    #: run reference entry, so a resume uses the placement under that experiment only.
    experiment_id: Optional[str] = None
    #: 0.4.8: the slot's bucket per sealed attribute of the served release (ids only, never labels), from the same tag
    #: snapshot as the variant; None exactly when nothing is measured (no block, or none of it readable). Both are per
    #: slot: a run reads them through the slot's pin, never by measuring the tags again.
    segments: Optional[Mapping[str, SegmentMembership]] = None
    #: Internal (AIR-2683; in no promise, hence the underscores): the placing release's id → (key, unknown) over the
    #: attributes it reads (``segment_attribute_index``), None exactly when that release has no block; and its
    #: generation. ``by_segment`` reads both from the pin, so a later release never re-reads a placed slot. A forced pin
    #: carries neither.
    _segment_attributes: Optional[Mapping[str, SegmentIndexEntry]] = field(default=None, compare=False, repr=False)
    _generation: Optional[int] = field(default=None, compare=False, repr=False)


class ReleaseResolver:
    def __init__(
        self,
        *,
        release: LoadedRelease,
        run_ref_key: bytes,
        agent_id: str,
        target: str,
        instance_id: str,
        now_ms: Callable[[], float],
        delimiters: Any = None,
        standing_directives: Optional[tuple[int, Sequence[Mapping[str, Any]]]] = None,
        tags: Optional[Callable[[], Mapping[str,str]]] = None,
        hold_observation: Optional[Callable[[], Optional[HoldObservation]]] = None,
        auto_advance: "str | Callable[[], str]" = "on",
        ramp_steps: Optional[dict[str, int]] = None,
        on_variant_rules_overlap: Optional[Callable[[str], None]] = None,
        on_run_split_unnamed: Optional[Callable[[str, str], None]] = None,
    ):
        self._tags = tags or (lambda: {})
        self.release = release
        self._run_ref_key = run_ref_key
        self._agent_id = agent_id
        self._target = target
        self._instance_id = instance_id
        self._now_ms = now_ms
        self._delimiters = delimiters
        #: Directives that outrank the release's own: (generation, directives) — the facade keeps the latest verified
        #: manifest's directives standing across a downgrade.
        self._standing = standing_directives
        #: 0.4.2: the newest rollout-hold read, kept by the facade's one merge point; a hold-gated plan walks only as far as
        #: it allows. None: no read (a hold-gated plan serves step 0).
        self._hold_observation = hold_observation or (lambda: None)
        #: 0.4.2: the local switch. ``"off"`` serves every experiment's own arm weights and never walks a plan.
        self._auto_advance = auto_advance
        #: 0.4.2: the step last computed per hold-gated experiment, owned by the caller so it outlives this resolver.
        self._ramp_steps = ramp_steps
        #: 0.4.8: called with the tag when more than one of a slot's variant rules matched a run (a writer's bug, served as
        #: the slot's own pin); the facade logs ``variant_rules_overlap`` once per distinct ``{tag, generation}``.
        self._on_variant_rules_overlap = on_variant_rules_overlap
        #: Called with (tag, experiment id) when a run split hashes a run that named no conversation id; the facade logs
        #: ``run_split_unnamed`` once per slot.
        self._on_run_split_unnamed = on_run_split_unnamed
        #: 0.4.8: the release's ``segments`` block, checked and compiled once (None: none); what this reader cannot read it
        #: does not measure.
        self._sealed: Optional[SealedSegments] = read_segments(self._payload.get("segments"))
        #: 0.4.8 (internal): False when part of that block went unread, for the host's one ``segments_unreadable`` line per
        #: activation; True with no block.
        self._segments_whole: bool = self._sealed is None or self._sealed.whole
        #: AIR-2683: the block's id → (key, unknown) index, built once per resolver and shared by every pin it places.
        self._segment_attributes: Optional[Mapping[str, SegmentIndexEntry]] = segment_attribute_index(self._sealed)

    @property
    def _payload(self) -> Mapping[str, Any]:
        return self.release.manifest["payload"]

    def directives(self) -> Sequence[Mapping[str, Any]]:
        """The directives in force: the standing set when it is as new as this release, else the release's own."""
        if self._standing and self._standing[0] >= self._payload["generation"]:
            return self._standing[1]
        return self._payload.get("directives", [])

    def disabled(self) -> Disabled:
        return disabled_from(self.directives())

    def experiments(self) -> list[Mapping[str, Any]]:
        """S16: every experiment this host acts on: one per slot it can serve."""
        return servable_experiments(self._payload)

    def frozen(self, tag: str, tags: Mapping[str, str]) -> bool:
        """A run this experiment would decide, with every arm disabled: refused, on a host that sits the experiment out too."""
        return frozen_experiment(self._payload, self.disabled().arms_for, tag, tags)

    def experiment_for(self, tag: str) -> Mapping[str, Any] | None:
        """S16: the experiment that decides a slot, by tag, else None."""
        return next((experiment for experiment in self.experiments() if experiment["tag"] == tag), None)

    def arms(self, experiment_or_tag: Mapping[str, Any] | str | None = None) -> list[dict[str, Any]] | None:
        """S9: an experiment's arms as they stand now — the signed plan walked on this host's clock, then any disabled
        arm's share handed to the control. None when there is no such experiment, or when every arm is disabled (a
        freeze for that slot). Without an argument: the first of ``experiments[]``."""
        if isinstance(experiment_or_tag, str):
            experiment = self.experiment_for(experiment_or_tag)
        elif experiment_or_tag is not None:
            experiment = experiment_or_tag
        else:
            listed = self.experiments()
            experiment = listed[0] if listed else None
        if not experiment:
            return None
        disabled = self.disabled().arms_for(experiment.get("experimentId"))
        step = self.ramp_step(experiment)
        return effective_arms(arms=experiment["arms"], ramp=experiment.get("ramp"), disabled_arms=disabled, now_ms=self._now_ms(), weight_bps=step.weight_bps)

    def ramp_step(self, experiment: Mapping[str, Any]) -> HeldRampStep:
        """0.4.2: the plan step this host serves for an experiment now (``held_ramp_step``): the clock's walk, a hold-gated
        plan's step from the newest hold read, or the arms' own weights when the plan is not walked. A run reads it once
        per slot, at its first place, so a clear or a re-hold changes the next run, never one in flight."""
        memory = self._ramp_steps
        experiment_id = experiment.get("experimentId")
        step = held_ramp_step(experiment=experiment, now_ms=self._now_ms(), observation=self._hold_observation(), auto_advance=self._auto_advance() if callable(self._auto_advance) else self._auto_advance, last_index=memory.get(experiment_id) if memory is not None else None)
        if memory is not None and step.index is not None:
            memory[experiment_id] = step.index
        return step

    def has_slot(self, tag: str) -> bool:
        """Whether this release holds a servable slot with this tag. Reads no disable and assigns nothing."""
        return any(entry.get("tag") == tag for entry in servable_slots(self._payload))

    def declares(self, name: str) -> bool:
        """Whether any prompt this release may serve, a variant or an arm's included, declares this variable."""
        return any(variable["name"] == name for pin, _arm in servable_pins(self._payload) for variable in pin.get("variables") or [])

    def resolve(self, tag: str, subject: Optional[str] = None, tags: Optional[Mapping[str,str]] = None, split: Optional[RunSplit] = None) -> ResolveOutcome:
        """The slot a subject gets for a tag, or why not. Refusals are data: the facade records them. ``split`` is read
        only by a ``subjectKey: "run"`` experiment (``RunSplit``); without it such an experiment hashes a fresh id per call."""
        payload = self._payload
        local_tags = self._tags() if tags is None else tags
        disabled = self.disabled()
        if disabled.agent:
            return ResolveOutcome(False, reason="disabled", tag=None)
        if tag in disabled.slots:
            return ResolveOutcome(False, reason="disabled", tag=tag)

        def present(entry: Mapping[str, Any]) -> bool:
            # A slot carrying `requires` is here only with every payload it names: main, steps and golden set (trust-chain.md M9).
            if "requires" not in entry:
                return True
            hashes = slot_hashes(entry)
            return len(hashes) > 0 and all(content_hash in self.release.payloads for content_hash in hashes)

        slot = next((entry for entry in servable_slots(payload) if entry.get("tag") == tag), None)
        if slot is None or not present(slot):
            return ResolveOutcome(False, reason="no_slot", tag=tag)
        cohort = self._cohort(tag, local_tags)
        # AIR-2683: the placing release's index and generation ride a served pin, beside (never inside) its cohort.
        placing = {"_segment_attributes": self._segment_attributes, "_generation": self.release.generation}
        # S16: the experiment for this slot — its own salt and arms, so two slots split independently.
        experiment = self.experiment_for(tag)
        # 0.4.4: the slot's variant comes first. A chosen variant serves its own pin, and no experiment applies to the slot
        # for this run (arm none, bucket None), so an experiment's freeze does not stop it; a slot disable still does
        # (above). A variant pin this release does not hold serves the slot, as no match would.
        variant = resolve_variant(slot, local_tags)
        # 0.4.8: two matching rules are a writer's bug. No winner is picked: the slot's own pin, and the host is told.
        if variant.overlap and self._on_variant_rules_overlap is not None:
            self._on_variant_rules_overlap(tag)
        if variant.variant_id != DEFAULT_VARIANT and present(variant.pin):
            return ResolveOutcome(True, AudienceReleaseSlot(variant.pin, "none", None, **cohort, variant_id=variant.variant_id, served_segments=variant.served_segments, **placing))
        if self.frozen(tag, local_tags):
            return ResolveOutcome(False, reason="disabled", tag=tag)
        # "run" (capability run_split): the run's own value, never the caller's subject, so one customer's runs land on arms
        # independently. A run split names its experiment beside the placement, a sat-out one too, so a resume can tell whose it is.
        by_run = bool(experiment) and experiment.get("subjectKey") == "run"
        experiment_id = experiment["experimentId"] if by_run else None
        none = ResolveOutcome(True, AudienceReleaseSlot(slot, "none", None, **cohort, experiment_id=experiment_id, **placing))
        # An own-tag override this release does not hold: sit out before assignment, so control runs here keep no candidate share.
        if experiment and any(entry["tag"] == tag and not present(entry) for arm in experiment["arms"] for entry in arm.get("overrides", [])):
            return none
        # What the run's reference recorded counts under a run split only, and only as this experiment's placement. A
        # sat-out entry naming no experiment (a host without run_split wrote it) counts too: that run stays out.
        recorded = split.recorded if by_run and split is not None else ()
        own = next((entry for entry in recorded if entry.get("experimentId") == experiment_id), None) or next((entry for entry in recorded if "experimentId" not in entry and entry.get("arm") == "none"), None)
        if own is not None and own.get("arm") == "none":
            return none
        kept = own if own is not None and type(own.get("bucket")) is int else None
        # A run that already started keeps its place: the audience is read at its first placement only.
        if not experiment or (kept is None and experiment.get("audience") and not matches_audience(experiment["audience"]["selector"],local_tags)):
            return none
        # The instance id only when the experiment asks for it: hashing the instance for an absent subject would split instances, not users.
        # "request": the subject, else a fresh id per call.
        if experiment.get("subjectKey") == "instance":
            subject_value = self._instance_id
        elif by_run:
            subject_value = split.value if split is not None else new_subject()
        else:
            subject_value = subject if subject is not None else new_subject()
        arms = self.arms(experiment)
        if arms is None:
            return ResolveOutcome(False, reason="disabled", tag=tag)
        if kept is not None:
            # The recorded arm while it stands (it exists, is not disabled and has a share), so new weights never move a run
            # that started; else its bucket on the weights in force. Every host and hook reads the same entry from the reference.
            off = self.disabled().arms_for(experiment_id)
            bucket = kept["bucket"]
            arm = next((entry for entry in arms if entry["arm"] == kept.get("arm") and entry["arm"] not in off and entry["weightBps"] > 0), None) or arm_for_bucket(bucket, arms)
        else:
            if by_run and split is not None and split.named is False and self._on_run_split_unnamed is not None:
                self._on_run_split_unnamed(tag, experiment_id)
            assigned = assign_arm(salt=experiment["salt"], subject=subject_value, arms=arms)
            arm, bucket = assigned.arm, assigned.bucket
        override = next((entry for entry in arm.get("overrides", []) if entry["tag"] == tag), None)
        return ResolveOutcome(True, AudienceReleaseSlot(override or slot, str(arm["arm"]), bucket, **cohort, experiment_id=experiment_id, **placing))

    def _cohort(self, tag: str, tags: Mapping[str, str]) -> dict[str, Any]:
        """0.4.8: what a run is measured in, from the tag snapshot the variant reads, as ``AudienceReleaseSlot`` fields.
        Every run carries ``run_minute``; it carries ``audience_ids`` and ``segments`` only when it was measured.
        ``segments`` is the slot's bucket per attribute this reader can read; ``audience_ids`` is those bucket ids with
        the ids of the observations the run matched (``run_audience_ids``)."""
        now = self._now_ms()
        # No block, or none of it readable: no segments, so nothing to attach.
        segments = measure_segments(self._sealed, tags) if self._sealed is not None and self._sealed.attributes else None
        # No observations in the release: none to match.
        observed = captured_audience_ids(self._payload["observations"], tag, tags, now) if "observations" in self._payload else None
        if segments is None and observed is None:
            return {"run_minute": minute_of(now)}
        segment_ids = [membership.id for membership in segments.values()] if segments is not None else []
        audience_ids = run_audience_ids(segment_ids, observed or ())
        return {"run_minute": minute_of(now), "audience_ids": audience_ids, **({"segments": segments} if segments is not None else {})}

    def text_of(self, slot: Mapping[str, Any]) -> str:
        """A slot's verified payload as text."""
        data = self.release.payloads.get(slot["contentHash"])
        if data is None:
            raise KeyError(f"payload {slot['contentHash']} not loaded")
        return data.decode("utf-8")

    def render(self, resolved: ReleaseSlot, values: Optional[Mapping[str, Any]] = None, *, fenced: Optional[Iterable[str]] = None, text: Optional[str] = None) -> Rendered:
        """Render a prompt slot the resolver already resolved. ``fenced`` names variables a source of ``end_user``
        trust filled: they are fenced whatever the slot declared. ``text`` is the payload already decoded by a caller
        that scanned it for placeholders, so it is not decoded twice."""
        slot = resolved.slot
        generation = self.release.generation
        rendered_text = self.render_text(tag=slot["tag"], text=self.text_of(slot) if text is None else text, variables=slot.get("variables", []), values=values or {}, fenced=fenced)
        run_minute = getattr(resolved, "run_minute", None) or minute_of(self._now_ms())
        audience_ids = getattr(resolved, "audience_ids", None)
        facts = RunRefFacts(self._agent_id, self._target, new_run_id(), (_entry(tag=slot["tag"], artifact_id=slot["artifactId"], version_id=slot["versionId"], model=slot["model"], arm=resolved.arm, bucket=resolved.bucket, run_minute=run_minute, audience_ids=audience_ids, experiment_id=getattr(resolved, "experiment_id", None)),))
        return Rendered(text=rendered_text, model=slot["model"], version_id=slot["versionId"], artifact_id=slot["artifactId"], arm=resolved.arm, generation=generation, run_ref=mint_run_ref(facts, self._run_ref_key), tag=slot["tag"], inference=copy_inference(slot.get("inference")), audience_ids=audience_ids, run_minute=run_minute, variant_id=getattr(resolved, "variant_id", None))

    def render_text(self, *, tag: str, text: str, variables: Sequence[Mapping[str, Any]], values: Mapping[str, Any], fenced: Optional[Iterable[str]] = None) -> str:
        """The one render path: a prompt's text or a workflow step's, with the slot's declarations and this
        resolver's delimiters, so both fence the same way. ``fenced`` tightens declarations to ``end_user``;
        nothing here can loosen one."""
        tighten = set(fenced or ())
        declared = [({**v, "trust": "end_user"} if v["name"] in tighten and v.get("trust") != "end_user" else v) for v in variables] if tighten else list(variables)
        return render_template(tag=tag, text=text, variables=declared, values=dict(values), delimiters=self._delimiters)

    def workflow(self, resolved: ReleaseSlot) -> Workflow:
        """A workflow slot's steps in ordinal order, each with its prompt text and run reference."""
        slot = resolved.slot
        if slot.get("kind") != "workflow" or not slot.get("steps"):
            raise ValueError(f"{slot['tag']} is not a workflow slot")
        run_minute = getattr(resolved, "run_minute", None) or minute_of(self._now_ms())
        audience_ids = getattr(resolved, "audience_ids", None)
        # One ref per step, one entry each, sharing one run id. The entry's tag is the slot's: rows never carry a step in ``tag``.
        run_id = new_run_id()
        steps = [
            WorkflowStep(
                step_id=step["stepId"],
                ordinal=step["ordinal"],
                version_id=step["promptVersionId"],
                artifact_id=step["promptArtifactId"],
                text=(self.release.payloads.get(step["contentHash"]) or b"").decode("utf-8"),
                run_ref=mint_run_ref(RunRefFacts(self._agent_id, self._target, run_id, (_entry(tag=slot["tag"], artifact_id=step["promptArtifactId"], version_id=step["promptVersionId"], model=slot["model"], arm=resolved.arm, bucket=resolved.bucket, run_minute=run_minute, audience_ids=audience_ids, experiment_id=getattr(resolved, "experiment_id", None)),)), self._run_ref_key),
                audience_ids=audience_ids, run_minute=run_minute,
                inference=copy_inference(step.get("inference")),
                model=slot["model"],
            )
            for step in ordered_steps(slot["tag"], slot["steps"])
        ]
        return Workflow(model=slot["model"], arm=resolved.arm, steps=steps, variables=list(slot.get("variables", [])))
