# app/worker.py — a queue worker: start once, one job is one run, stop before the process exits so the last runs'
# telemetry is written.
import signal

from airprompter_root import start_airprompter

ap = start_airprompter()
stopping = False


def _stop(*_):
    global stopping
    stopping = True


signal.signal(signal.SIGTERM, _stop)


def serve(queue, handle_job) -> None:
    try:
        while not stopping:
            job = queue.get()
            with ap.run(subject=job["user_id"]):  # instrumented clients and adapters join this run
                handle_job(job)
    finally:
        ap.stop()
