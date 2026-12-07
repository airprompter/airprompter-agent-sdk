# app/handler.py — serverless (AWS Lambda, Cloud Functions): start once per cold start with sync mode "on_invoke", and
# wrap each invocation in ap.invoke, which writes that invocation's telemetry before it returns. One invocation, one run.
from airprompter_root import airprompter_options
from airprompter_agent import AirPrompterAgent

ap = AirPrompterAgent.start(**{**airprompter_options(), "sync": {"mode": "on_invoke"}})  # reused while warm


def handler(event, context):
    def work():
        with ap.run(subject=event["user_id"]) as run:
            placed = run.place("support.reply")
            # … call your model (or an instrumented client) with placed.instructions when placed.kind == "approved" …
            return {"kind": placed.kind, "run_ref": run.run_ref}

    return ap.invoke(work)
