# app/main.py — one request is one run: `ap.run` around the invoke; a stream is read inside it; a graph that
# interrupts owns its run (open_run / with_run / end(interrupted=True)) and the resume reopens it by its reference.
import atexit

from airprompter_agent import RunInput
from airprompter_root import start_airprompter
from graph import SupportContext, create_support_graph
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from langgraph.types import Command

ap = start_airprompter()
atexit.register(ap.stop)
graph = create_support_graph(ap, ChatOpenAI(model="gpt-5-mini"), checkpointer=InMemorySaver())  # durable in production
run_refs: dict[str, str] = {}  # your own store, keyed by thread


def ask(orders, user_id: str, thread_id: str, question: str) -> dict:
    config = {"configurable": {"thread_id": thread_id}}
    run = ap.open_run(RunInput(subject=user_id, conversation_id=thread_id))  # this graph can interrupt: it owns its run
    with ap.with_run(run):
        out = graph.invoke({"messages": [{"role": "user", "content": question}]}, config, context=SupportContext(orders, user_id))
    if "__interrupt__" in out:
        run_refs[thread_id] = run.run_ref  # park it; the resume continues the same run
        run.end(interrupted=True)
        return {"waiting_for": out["__interrupt__"]}
    run.end()
    return {"text": out["messages"][-1].text, "run_ref": run.run_ref}


def resume(orders, user_id: str, thread_id: str, approval) -> dict:
    config = {"configurable": {"thread_id": thread_id}}
    run = ap.open_run(RunInput(subject=user_id, conversation_id=thread_id, resume=run_refs.get(thread_id)))
    try:
        with ap.with_run(run):
            out = graph.invoke(Command(resume=approval), config, context=SupportContext(orders, user_id))
        return {"text": out["messages"][-1].text, "run_ref": run.run_ref}
    finally:
        run.end()


def ask_streaming(orders, user_id: str, thread_id: str, question: str, send) -> None:
    # graph.stream returns before the graph runs: read the whole stream inside the run.
    with ap.run(subject=user_id, conversation_id=thread_id):
        for chunk in graph.stream({"messages": [{"role": "user", "content": question}]}, {"configurable": {"thread_id": thread_id}}, context=SupportContext(orders, user_id), stream_mode="messages"):
            send(chunk)
