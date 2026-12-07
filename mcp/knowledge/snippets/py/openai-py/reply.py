# app/reply.py — after: the client is instrumented once, with the slot it serves. Inside `ap.run` the approved
# instructions, the release's model and its sealed settings go on every call, measured into one run.
from airprompter_agent import AirPrompterAgent
from airprompter_agent.frameworks.openai import instrument
from openai import OpenAI


def create_replier(ap: AirPrompterAgent, client: OpenAI):
    openai = instrument(client, ap, slot="support.reply")

    def reply(user_id: str, question: str) -> dict:
        with ap.run(subject=user_id) as run:
            completion = openai.chat.completions.create(model="gpt-5-mini", messages=[{"role": "user", "content": question}])
            return {"text": completion.choices[0].message.content, "run_ref": run.run_ref}  # read run_ref late

    def reply_streaming(user_id: str, question: str, send) -> None:
        # With a slot, stream with create(stream=True), read inside the run (a .stream() helper passes through unmeasured).
        with ap.run(subject=user_id):
            for chunk in openai.chat.completions.create(model="gpt-5-mini", stream=True, messages=[{"role": "user", "content": question}]):
                send(chunk.choices[0].delta.content or "" if chunk.choices else "")

    return reply, reply_streaming
