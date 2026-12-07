# app/dev.py — the local loop's entry (with `airprompter dev ./prompts` running): the same agent on the local
# registry. The only module that imports airprompter_dev.
import atexit

from agent import answer, create_support_agent
from airprompter_dev import start_dev_airprompter

ap = start_dev_airprompter()
atexit.register(ap.stop)
support_agent = create_support_agent(ap)

if __name__ == "__main__":
    print(answer(support_agent, "dev-user", "Where is my order A-1001?")["text"])
