# app/reply.py — before: the system prompt and model are in code.
from anthropic import Anthropic

client = Anthropic()


def reply(question: str):
    return client.messages.create(model="claude-haiku-4-5", max_tokens=1024, system="You are a support agent.", messages=[{"role": "user", "content": question}]).content
