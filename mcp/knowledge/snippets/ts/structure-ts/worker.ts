// src/worker.ts — a queue worker: start once, one job is one run, stop before the process exits so the last runs'
// telemetry is written.
import { startAirPrompter } from "../root/airprompter.js"; // in your app: "./airprompter.js"

declare const queue: { next(): Promise<{ userId: string; text: string } | undefined> };
declare function handleJob(job: { userId: string; text: string }): Promise<void>;

const ap = await startAirPrompter();
let stopping = false;
process.once("SIGTERM", () => (stopping = true));

while (!stopping) {
  const job = await queue.next();
  if (!job) continue;
  await ap.run({ subject: job.userId }, () => handleJob(job)); // instrumented clients and adapters join this run
}
await ap.stop();
