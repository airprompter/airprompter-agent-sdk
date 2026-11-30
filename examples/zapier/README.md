# Zapier

A Zap that triages a support ticket on the prompt approved in AirPrompter.
It gets the prompt, runs it in Zapier's own AI step, and reports the run:

```text
Webhooks by Zapier ─▶ AirPrompter Agents: Get Prompt ─▶ AI by Zapier ─▶ AirPrompter Agents: Report Run
Catch Hook            Slot: support.triage              Prompt:          Run Reference:
                      ticket: Ticket                    Get Prompt's     Get Prompt's
                      Subject: Customer Id              Prompt           Run Reference
```

**Get Prompt** returns the approved version of the slot `support.triage`,
rendered with the ticket, and the model that version pins. **AI by Zapier**
runs that text in Zapier. **Report Run** sends the run's counts against the
run reference Get Prompt returned. That report is the run's one count. No
model runs on AirPrompter, and the prompt text, the ticket and the answer
stay in Zapier.

Zapier has no Zap file to import for an app built with the Zapier CLI, so
this README is the template: the steps below, in order.
[`zap.json`](zap.json) lists the same steps for the CI check.

You need a Zapier account, an AirPrompter agent with an Update key, and
**Node 22 or later** with npm to push the app. A Zap runs in Zapier's cloud,
so it cannot reach a local `airprompter dev` registry: this example needs
a real agent.

> **Not in Zapier's app directory yet.** The AirPrompter Agents app is
> private until it is published: searching Zapier for it finds nothing.
> Until then, push it from this repository to your own Zapier account (step
> 2), and it shows up in that account's Zap editor. Nobody has pushed it to
> a live Zapier account yet, so these steps have not been run end to end.

## Run it

1. **Approve the prompt in AirPrompter.** In the AirPrompter console,
   approve a prompt with one variable, `ticket`, such as the text of
   [`../prompts/support/triage.md`](../prompts/support/triage.md). Attach it
   to an agent as the slot `support.triage`, promote a release to an
   environment, and mint an Update key for that environment (Agents › your
   agent › Keys).

2. **Push the app to your Zapier account.** From a clone of this repository:

   ```sh
   git clone --depth 1 https://github.com/airprompter/airprompter-agent-sdk
   cd airprompter-agent-sdk/integrations/zapier
   npm ci
   npx --yes --package zapier-platform-cli@19.3.0 zapier-platform login
   npx --yes --package zapier-platform-cli@19.3.0 zapier-platform register "AirPrompter Agents"
   npm run build && npx --yes --package zapier-platform-cli@19.3.0 zapier-platform push
   ```

   `register` runs once per Zapier account and writes `.zapierapprc`, which
   git ignores. Run `npm run build` and `push` again after you pull a newer
   version.

3. **The trigger.** Create a Zap. For the trigger, choose **Webhooks by
   Zapier** › **Catch Hook**, then send it a test ticket:

   ```sh
   curl -X POST "<your Catch Hook URL>" -H 'content-type: application/json' \
     -d '{"customer_id":"customer-42","ticket":"I was charged twice for order A-1001 and I want one of the payments back."}'
   ```

   Any trigger that carries the ticket text works in its place, such as a
   new helpdesk ticket. Webhooks by Zapier needs a paid Zapier plan.

4. **Get Prompt.** Add an action: **AirPrompter Agents** › **Get Prompt**.
   Connect it with your **Agent ID**, the **Update key** and its
   **Environment**. Leave **API base URL** and **Root key (advanced)** as
   they are: the app pins AirPrompter's production root. If the connection
   test reports `protocol_unsupported`, production does not serve the
   manifests this version reads yet
   ([Connecting](../../integrations/zapier/README.md#connecting)). Then set:

   | Field | Value |
   | -- | -- |
   | Slot | `support.triage` |
   | ticket | the trigger's **Ticket** |
   | Subject | the trigger's **Customer Id** |

   The **ticket** field appears once the slot is chosen: the fields follow
   the slot's approved version. Test the step. Its output holds the
   rendered **Prompt**, the **Model** the version pins, and a **Run
   Reference**.

5. **The AI step.** Add an action: **AI by Zapier**. Set its **Prompt** to
   Get Prompt's **Prompt**. Its model is a choice in the step, not a field
   you can map, so to run the model the version pins, choose **Bring Your
   Own Key**, OpenAI, and the model Get Prompt's **Model** shows
   (`gpt-5-mini` for `triage.md`). Test the step.

6. **Report Run.** Add an action: **AirPrompter Agents** › **Report Run**.
   Set **Run Reference** to Get Prompt's **Run Reference**. AI by Zapier
   does not output token counts, so leave **Input Tokens** and **Output
   Tokens** empty; map them when your AI step is one that outputs them.
   Test the step, then publish the Zap.

Each ticket now runs on the version AirPrompter serves for
`support.triage`. Approve a new version, or start an A/B test, in
AirPrompter, and the next run picks it up. The Zap does not change.

## How CI checks it

A Zap runs only in Zapier's cloud, so it is not part of the `examples`
job. Instead, the `Zapier integration` job in
[`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) builds the app
and runs [`../ci/check-automations.mjs`](../ci/check-automations.mjs) `zapier`, which checks that:

- each AirPrompter step in `zap.json` names an action, a label and input
  fields the built app declares, the variable fields match
  `../prompts/support/triage.md`, and every mapped output is one the step
  outputs;
- this README names those steps and outputs, and its commands name scripts
  that exist and the `zapier-platform-cli` version the app is validated
  with.

The app itself is tested in `integrations/zapier` with Zapier's app tester,
against `airprompter dev`'s own code.

To run the same check yourself, from the repository root:

```sh
(cd integrations/zapier && npm ci && npm run build)
node examples/ci/check-automations.mjs zapier
```

## Make it your Zap

- **The slot.** Choose your own slot in Get Prompt and fill the variables
  it shows. One Get Prompt step serves one slot.
- **The Subject.** Map your customer, ticket or user id, so each one stays
  on one version when you run an A/B test. Leave it empty to split each run
  at random by the weights set in AirPrompter.
- **Ratings and errors.** Report Run takes a **Thumbs** or a 1–5
  **Rating**, and the AI step's **Error** if it failed (only its kind is
  sent). If AirPrompter cannot take the report, Zapier retries the step.
- **After the AI step.** Send the answer where it goes, such as a reply on
  the ticket, in a step after the AI step.

The [app's README](../../integrations/zapier/README.md) covers the
connection fields, where the signed copy is kept, and what happens while
AirPrompter is unreachable. AirPrompter never sees the ticket, the prompt
Zapier ran or the answer: Report Run sends counts and an error class only.
