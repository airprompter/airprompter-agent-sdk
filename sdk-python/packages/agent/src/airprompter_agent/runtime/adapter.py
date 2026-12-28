"""What the framework adapters share, for ``airprompter_agent.frameworks.contract`` alone: the one module allowed to
import this one (``tools/lint_imports.py``). It is not on ``airprompter_agent.runtime``, so none of it falls under the 1.0
promise until the contract itself does. The TypeScript twin is ``runtime/adapter/index.ts``.

Example::

    # frameworks/contract.py
    from airprompter_agent.runtime.adapter import acquire_run, begin_measure, choose_model, measure_call, settings_for
"""

from .adapt import AcquiredRun, MappedSettings, Measure, _approved_of, _begin_call, _elapsed_ms, _one_sampling_chat, _place_filled, _place_filled_async, acquire_run, apply_settings, begin_measure, choose_model, measure_call, measure_call_async, say_unsupported_once, settings_for
from .chat import ChatAccumulator, place_chat
from .events import ADAPTER_EVENTS
from .inference import refused_at_api_version
from .instrument import ApplyPlacement, InstrumentRuntime, Refuses, instrument_client
from .proxy import ClientMethod, Pending, StreamAccumulator, read_field
from .run import SlotFill as _SlotFill

__all__ = [
    # Internal even here: for ``frameworks/contract._open_call`` alone (AIR-2547), the LiteLLM adapter (AIR-2648), and
    # LangChain prompt tools (``_place_filled``, ``_SlotFill``).
    "_SlotFill",
    "_place_filled",
    "_place_filled_async",
    "_approved_of",
    "_begin_call",
    "_elapsed_ms",
    "_one_sampling_chat",
    "ADAPTER_EVENTS",
    "AcquiredRun",
    "ApplyPlacement",
    "ChatAccumulator",
    "ClientMethod",
    "InstrumentRuntime",
    "MappedSettings",
    "Measure",
    "Pending",
    "Refuses",
    "StreamAccumulator",
    "acquire_run",
    "apply_settings",
    "begin_measure",
    "choose_model",
    "instrument_client",
    "measure_call",
    "measure_call_async",
    "place_chat",
    "read_field",
    "say_unsupported_once",
    "refused_at_api_version",
    "settings_for",
]
