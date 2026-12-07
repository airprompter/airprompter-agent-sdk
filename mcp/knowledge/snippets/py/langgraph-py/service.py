# app/service.py — one request is one run: `ap.run` around the invoke; a stream is read inside it; a graph that
# interrupts owns its run (open_run / with_run / end(interrupted=True)) and the resume reopens it by its reference.
# Everything it needs is passed in: the runtime, the graph, the clients, the store for parked run references.
from typing import Any, Callable, MutableMapping

from airprompter_agent import AirPrompterAgent, RunInput
from graph import SupportContext
from langgraph.types import Command


class SupportService:
    def __init__(self, ap: AirPrompterAgent, graph: Any, orders: Any, run_refs: MutableMapping[str, str]):
        self.ap, self.graph, self.orders, self.run_refs = ap, graph, orders, run_refs

    def _config(self, thread_id: str) -> dict:
        return {"configurable": {"thread_id": thread_id}}

    def ask(self, user_id: str, thread_id: str, question: str) -> dict:
        run = self.ap.open_run(RunInput(subject=user_id, conversation_id=thread_id))  # this graph can interrupt
        interrupted = False
        try:
            with self.ap.with_run(run):
                out = self.graph.invoke({"messages": [{"role": "user", "content": question}]}, self._config(thread_id), context=SupportContext(self.orders, user_id))
            self.run_refs[thread_id] = run.run_ref  # kept server-side: to resume, or for a later thumbs
            if "__interrupt__" in out:
                interrupted = True
                return {"waiting_for": out["__interrupt__"]}
            return {"text": out["messages"][-1].text}
        finally:
            run.end(interrupted=interrupted)

    def resume(self, user_id: str, thread_id: str, approval: Any) -> dict:
        run = self.ap.open_run(RunInput(subject=user_id, conversation_id=thread_id, resume=self.run_refs.get(thread_id)))
        try:
            with self.ap.with_run(run):
                out = self.graph.invoke(Command(resume=approval), self._config(thread_id), context=SupportContext(self.orders, user_id))
            return {"text": out["messages"][-1].text}
        finally:
            run.end()

    def ask_streaming(self, user_id: str, thread_id: str, question: str, send: Callable[[Any], None]) -> None:
        # graph.stream returns before the graph runs: read the whole stream inside the run.
        with self.ap.run(subject=user_id, conversation_id=thread_id):
            for chunk in self.graph.stream({"messages": [{"role": "user", "content": question}]}, self._config(thread_id), context=SupportContext(self.orders, user_id), stream_mode="messages"):
                send(chunk)
