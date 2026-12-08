# app/handler.py — serverless (AWS Lambda, Cloud Functions): start once per cold start with sync mode "on_invoke", and
# wrap each invocation in ap.invoke, which writes that invocation's telemetry before it returns. One invocation, one
# run; its reference stays server-side.
from airprompter_root import start_airprompter

ap = start_airprompter(sync={"mode": "on_invoke"})  # reused while warm


def reply_with(instructions, question: str) -> str:
    raise NotImplementedError  # your model call; an instrumented client or an adapter places and measures for you


def save_run_ref(request_id: str, run_ref: str) -> None:
    raise NotImplementedError  # your own store, for a later thumbs up or down


def handler(event, context):
    def work():
        with ap.run(subject=event["user_id"]) as run:
            placed = run.place("support.reply")
            text = reply_with(placed.instructions if placed.kind == "approved" else None, event["question"])
            save_run_ref(event["request_id"], run.run_ref)  # never sent to the client
            return {"request_id": event["request_id"], "text": text}

    return ap.invoke(work)
