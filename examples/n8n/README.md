# n8n

An n8n workflow that triages a support ticket on the prompt approved in
AirPrompter. It gets the prompt, runs it in n8n's own OpenAI step, and
reports the run. The whole workflow is [`workflow.json`](workflow.json),
ready to import:

```text
Start ─▶ Sample Ticket ─▶ AirPrompter: Get Prompt ─▶ OpenAI: Message a Model ─▶ AirPrompter: Report Run
                          slot: support.triage       model:  {{ $json.model }}   Run Reference:
                          ticket: {{ $json.ticket }} prompt: {{ $json.prompt }}  {{ $('Get Prompt').item.json.runRef }}
                          Subject: {{ $json.customerId }}                        Token Usage: Detect From Input Item
```

**Get Prompt** returns the approved version of the slot `support.triage`,
rendered with the ticket, and the model that version pins. **Message a
Model** runs that text on that model with your OpenAI key, in n8n. **Report
Run** sends the token counts it reads from the OpenAI step's output, against
the run reference Get Prompt returned. That report is the run's one count.
No model runs on AirPrompter, and the prompt text, the ticket and the
answer stay in n8n.

You need **self-hosted n8n 2.x**, an OpenAI API key, and an AirPrompter
agent with an Update key. The workflow uses the OpenAI node at version 2.3
and is written against n8n 2.49.8, the version the node's own live check
runs; that n8n needs Node 24. Building the AirPrompter package from this
repository needs **Node 22 or later** and npm. To try the first two steps without an account, see
[Without an account](#without-an-account).

> **On npm as [`n8n-nodes-airprompter`](https://www.npmjs.com/package/n8n-nodes-airprompter).**
> Install it from **Settings › Community Nodes › Install**, as step 2 shows.
> It runs on self-hosted n8n only, not n8n Cloud
> ([why](../../integrations/n8n/README.md#n8n-verification)).

## Run it

1. **Approve the prompt in AirPrompter.** In the AirPrompter console,
   approve a prompt with one variable, `ticket`, such as the text of
   [`../prompts/support/triage.md`](../prompts/support/triage.md). Attach it
   to an agent as the slot `support.triage`, promote a release to an
   environment, and mint an Update key for that environment (Agents › your
   agent › Keys).

2. **Install the AirPrompter node into n8n.** Start n8n (`npx --yes
   n8n@2.49.8`, on Node 24), open **Settings › Community Nodes › Install**,
   enter `n8n-nodes-airprompter` and confirm. n8n runs npm, which installs
   the package with its one dependency, `@airprompter/agent-sdk`.

   To run this repository's own build instead, for a change not yet
   released, clone it, build and pack the node, install the package file
   where n8n keeps community packages, then start (or restart) n8n:

   ```sh
   git clone --depth 1 https://github.com/airprompter/airprompter-agent-sdk
   cd airprompter-agent-sdk/integrations/n8n
   npm ci --legacy-peer-deps && npm run build && npm pack
   pkg="$PWD/n8n-nodes-airprompter-0.1.0.tgz"
   mkdir -p ~/.n8n/nodes && cd ~/.n8n/nodes
   [ -f package.json ] || echo '{"name":"installed-nodes","private":true}' > package.json
   npm install --omit=dev --omit=peer "$pkg"
   npx --yes n8n@2.49.8   # on Node 24
   ```

   The `package.json` keeps npm installing into `~/.n8n/nodes` rather than
   a parent folder. If n8n keeps its data somewhere else, use
   `$N8N_USER_FOLDER/.n8n/nodes` in place of `~/.n8n/nodes`. After a
   restart, the node panel lists **AirPrompter** and **AirPrompter
   Trigger**.

3. **Import the workflow.** In n8n, create a workflow, open its **⋯** menu ›
   **Import from File**, and choose `examples/n8n/workflow.json`.

4. **Add the two credentials.** Open **Get Prompt** and create an
   **AirPrompter Agent API** credential with your agent's **Agent ID**, the
   **Update Key** and the **Environment** the key is bound to. Leave the
   other fields as they are: the node pins AirPrompter's production root.
   The credential test fetches the signed release and verifies it; the
   [credential reference](../../integrations/n8n/README.md#credentials)
   says what each failure means, such as `protocol_unsupported` while
   production does not serve the manifests this version reads. Choose the same credential on **Report
   Run**. On **Message a Model**, create an **OpenAI** credential with your
   API key.

5. **Run it.** Click **Execute workflow**. Get Prompt shows the rendered
   prompt, the model the version pins and a `runRef`. Message a Model
   answers with one line, such as `billing - …`. Report Run shows
   `airprompter.reported: true` and the token counts it sent, and the run
   shows in the agent's metrics in AirPrompter.

Approve a new version, or start an A/B test, in AirPrompter, and the next
execution runs on it. The workflow does not change.

Message a Model keeps **Simplify Output** off, so its output holds the
`usage` that Report Run reads. The answer is the message item in its
`output` list, after a reasoning item:
`{{ $('Message a Model').item.json.output.find(o => o.type === 'message').content[0].text }}`.

## Without an account

A local registry serves the prompt and takes the run report, so the whole
workflow runs with no AirPrompter account.

1. Install the `airprompter` CLI, which is not on npm:
   [Before you start](../README.md#before-you-start-the-airprompter-cli).
   Then, from the repository root, in its own terminal:

   ```sh
   airprompter dev examples/prompts
   ```

   This serves `examples/prompts/` as a signed registry on
   `http://127.0.0.1:4180`. Each file is a slot, so `support/triage.md` is
   `support.triage`, with one variable, `ticket`. The first run makes a dev
   root key in `examples/prompts/.airprompter-dev/`. n8n in Docker cannot
   reach the host's `127.0.0.1`: add `--host 0.0.0.0` (which puts the
   registry and its fixed key on your network) and use
   `http://host.docker.internal:4180` below.

2. Give the **AirPrompter Agent API** credential these values:

   | Field | Value |
   | -- | -- |
   | Agent ID | `agt_dev` |
   | Update Key | `apa_dev_local`, the local registry's fixed key |
   | Environment | `dev` |
   | Root Public Key | the contents of `examples/prompts/.airprompter-dev/root.pub.json` |
   | API Base URL | `http://127.0.0.1:4180` |
   | AirPrompter Deployment | Dev |

3. Execute the workflow. Report Run delivers to the registry, which logs one
   line per report, such as `upload segment=… runs=1 inputTokens=… outputTokens=…`,
   and writes its rows under `examples/prompts/.airprompter-dev/telemetry/`.
   Edit `examples/prompts/support/triage.md` and save: the registry signs a
   new version, and the next execution runs on it.

## How CI checks it

n8n is not part of the `examples` job: that job runs code agents against a
fake provider, and this workflow needs a running n8n. Instead, the `n8n
integration` job in [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml)
builds the node and runs [`../ci/check-automations.mjs`](../ci/check-automations.mjs) `n8n`, which
checks that:

- every AirPrompter node in `workflow.json` names a node type, version,
  operation and parameters that the built package declares, and every
  other node is one of n8n's own at the version this README names;
- Message a Model runs Get Prompt's prompt on its model with Simplify
  Output off, and feeds Report Run, which detects its usage;
- the connections and every `$('…')` reference name a node in the workflow;
- the slot and its variables match `../prompts/support/triage.md`;
- this README's install commands name scripts that exist and the package
  file the build writes, and its n8n version is the one the node's live
  check runs.

The node itself is tested in `integrations/n8n` against `airprompter dev`'s
own code, and its live check runs it in a real n8n
([`qa/README.md`](../../integrations/n8n/qa/README.md)).

To run the same check yourself, from the repository root:

```sh
(cd integrations/n8n && npm ci --legacy-peer-deps && npm run build)
node examples/ci/check-automations.mjs n8n
```

## Make it your workflow

- **The trigger.** Replace **Start** and **Sample Ticket** with the step
  your tickets come from (a Webhook, a helpdesk trigger, Gmail), and map its
  ticket text to **ticket** and its customer id to **Subject** in Get
  Prompt. The Subject keeps each customer on one version when you run an A/B
  test. It is hashed in n8n and never sent.
- **The slot.** Choose your slot in Get Prompt. The **Variables** fields
  follow the slot's approved version.
- **After the model.** Send the answer where it goes, such as a reply on
  the ticket, in a step after Report Run, with the expression above.
- **Ratings.** Add **Thumbs** or a 1–5 **Rating** under Report Run's
  **Additional Fields** when you have one, and turn on **Retry On Fail** on
  Report Run: if AirPrompter cannot take the report, the step fails and can
  be retried, and nothing is counted until it succeeds.

The model call stays in n8n. AirPrompter never sees your OpenAI key, the
ticket or the answer: Report Run sends counts and an error class only.
