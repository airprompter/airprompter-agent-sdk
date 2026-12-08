# app/reply.py — before: LiteLLM with the prompt in code.
import litellm


def reply(question: str):
    return litellm.completion(model="gpt-5-mini", messages=[{"role": "system", "content": "You are a support agent."}, {"role": "user", "content": question}])
