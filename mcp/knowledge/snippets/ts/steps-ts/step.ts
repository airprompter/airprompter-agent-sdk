// A no-code automation step (one invocation per step, nothing kept warm): get the approved prompt, run it in the
// platform's own AI step, then report the run once. A platform keeps the signed copy in its own KvStore; MemoryKvStore stands in.
import { MemoryKvStore, createAutomationClient, kvAutomationDatastore } from "@airprompter/agent-sdk/frameworks/steps";

declare const credentials: { agentId: string; updateKey: string };

export async function getPrompt(ticket: string, customerId: string) {
  const client = createAutomationClient({ agentId: credentials.agentId, updateKey: credentials.updateKey, baseUrl: "https://api.airprompter.com", datastore: kvAutomationDatastore(new MemoryKvStore()) });
  const served = await client.getPrompt({ slot: "support.triage", variables: { ticket }, subject: customerId });
  // … the platform's AI step runs served.prompt on served.model …
  await client.reportRun({ runRef: served.runRef, inputTokens: 812, outputTokens: 96 });
  return served;
}
