# app/main.py — the production entry: start AirPrompter once, build the graph and the service from it.
import atexit

from airprompter_root import start_airprompter
from graph import create_support_graph
from langchain_openai import ChatOpenAI
from langgraph.checkpoint.memory import InMemorySaver
from service import SupportService

ap = start_airprompter()
atexit.register(ap.stop)
graph = create_support_graph(ap, ChatOpenAI(model="gpt-5-mini"), checkpointer=InMemorySaver())  # durable in production
service = SupportService(ap, graph, orders=None, run_refs={})  # your own orders client and run-reference store
