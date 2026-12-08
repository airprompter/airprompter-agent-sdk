# app/reply.py — before: the prompt and model are in code.
from openai import OpenAI

client = OpenAI()


def reply(question: str):
    completion = client.chat.completions.create(model="gpt-5-mini", messages=[{"role": "system", "content": "You are a support agent."}, {"role": "user", "content": question}])
    return completion.choices[0].message.content
