# app/main.py — the production entry: start AirPrompter once, build the agent with it, stop it on shutdown.
import atexit

from agent import answer, create_support_agent
from airprompter_root import start_airprompter

ap = start_airprompter()
atexit.register(ap.stop)  # ends open runs and writes the content-free telemetry before the process exits
support_agent = create_support_agent(ap)


def handle(user_id: str, question: str) -> dict:
    out = answer(support_agent, user_id, question)
    # Keep the run reference beside the answer, keyed by your own message id; the client gets the id only.
    message_id = save_answer(user_id, out["text"], out["run_ref"])
    return {"message_id": message_id, "text": out["text"]}


def save_answer(user_id: str, text: str, run_ref: str) -> str:
    raise NotImplementedError  # your own storage
