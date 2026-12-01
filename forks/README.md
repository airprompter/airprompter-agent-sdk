# Agent SDK forks

We keep a copy of each agent framework and provider SDK that this repository integrates with, in the `airprompter`
org. There are twelve public forks and two private mirrors, listed in [`forks.json`](forks.json). They are a
reference and a fallback only. Customers install from npm and PyPI, so a fork does not stop an upstream release
from reaching a customer: the SDK's peer ranges and [`wrap-latest.yml`](../.github/workflows/wrap-latest.yml) do
that. We never change the forks' code. Shipping a patch from one would be a new owner decision.

| Kind | Repositories |
|---|---|
| Public forks (Actions, issues, wiki and projects off) | `langchainjs`, `langgraphjs`, `openai-node`, `anthropic-sdk-typescript`, `vercel-ai`, `openai-agents-js`, `langchain`, `langgraph`, `openai-agents-python`, `pydantic-ai`, `openai-python`, `anthropic-sdk-python` |
| Private mirrors (Actions off; no fork link; `ee/LICENSE` and `enterprise/LICENSE.md` forbid redistributing those folders) | `mastra`, `litellm`. **Never make either public.** |

## Tracking upstream

[`sync-forks.yml`](../.github/workflows/sync-forks.yml) runs daily at 05:41 UTC and on demand. The forks' own
Actions stay off. It runs [`scripts/forks/sync.mjs`](../scripts/forks/sync.mjs), which does the following:

- **Default branch, fast-forward only.** Upstream's branch and ours are fetched, and upstream's is pushed without
  force. This works the same way for forks and mirrors. A branch that has diverged is refused and reported, never
  merged. GitHub's `merge-upstream` is not used because it would write a merge commit. A private mirror that has
  turned public is not pushed to.
- **Tags.** Every upstream tag we lack is added. Ours are never overwritten or deleted:
  - When upstream moves a tag or deletes one, the run reports it and keeps ours.
  - That repository gets no new tags until someone checks the change and acknowledges it under
    `acknowledgedTagChanges` as `{ "tag": …, "upstream": "<the commit upstream now names>" }` (or `null` for a
    deletion). An acknowledgement covers that one change: if the tag moves again, the run reports it again.
  - A floating pointer that moves on every build (a nightly, `*-bleeding`) goes under `ignoreTags`. It is never
    copied, compared or reported. pydantic-ai's `clai2-bleeding` is the one there today.
  - A tag counts as moved only when the commit it names changes, so re-creating an annotated tag on the same commit
    is not reported.
- **`compat/*`** tags are ours and the sync never touches them.

Try it without a token: `node scripts/forks/sync.mjs --dry-run` plans the public forks and pushes nothing.

**Owner setup, once.** Until this is done, nothing is synced or tagged, and nothing goes red:
- the daily run posts a notice, "Fork sync is waiting on FORK_SYNC_TOKEN", and stays green;
- an SDK release's `compat-tags` job stays green but posts a **warning**: "0 of N compat tag(s) … created", every
  tag still owed, every tested package it could not plan, and the command to create them later.

A sync started by hand fails and says why.

1. Allow fine-grained tokens on the `airprompter` org. If the org requires approval, an org owner approves the
   token.
2. Create a fine-grained token:
   - **Resource owner:** `airprompter`.
   - **Repositories:** "Only select repositories", then all fourteen above, including the private `mastra` and
     `litellm`.
   - **Permissions:** **Contents: read and write** and **Workflows: read and write**. Metadata: read is added
     automatically. Workflows access is needed because a fast-forward can bring upstream's own
     `.github/workflows` changes.

   The person who creates it needs write access to all fourteen.
3. Give it an expiry, up to 366 days, and set a reminder to rotate it. The token belongs to that person: if they
   leave the org, the sync and the compat tagging stop.
4. Add it as the repository secret `FORK_SYNC_TOKEN` on `airprompter/airprompter-agent-sdk`.
5. Check it:
   1. Run **Sync the agent SDK forks** with `dry_run` on.
   2. Run it for real with `only: airprompter/vercel-ai`. That is the largest first run: 1,856 tags, in batches of
      200.
   3. Run it with no `only`.

## When the sync fails

Open the run summary, or the `fork-sync-report` artifact, which lists both commits for each moved tag.

- **Moved or deleted upstream.** That repository is paused: it gets no new tags until someone decides. Compare
  `https://github.com/<upstream>/compare/<ours>...<theirs>`.
  - **A floating pointer** (a nightly, `*-bleeding`, `latest`): in a PR, add it to that repository's `ignoreTags`,
    with a line in `$ignoreTags` saying what you saw and when.
  - **The same release re-tagged:** add the `{ "tag", "upstream" }` pair that the run's note prints to
    `acknowledgedTagChanges`.
  - **A release tag that now names different code, or was deleted:** tell the owner before acknowledging it, and
    check whether a `compat/*` tag on that fork names the old commit. Ours stays as it was either way.
  - After the PR merges, run the workflow with `only: airprompter/<repo>`.
- **"not a fast-forward" on the default branch.** Our branch has a commit upstream lacks, or
  upstream rewrote its history. Do not force-push: the forks' code never changes without an owner decision.
- **"failed … remote rejected" on the default branch.** GitHub refused the push. Usually `FORK_SYNC_TOKEN` lacks
  **Workflows: read and write** (the message names a workflow file), or a branch rule on the fork blocks it. Fix the
  token or the rule, then run the workflow with `only: airprompter/<repo>`.
- **HTTP 401, 403 or 404, or "Repository not found".** `FORK_SYNC_TOKEN` has expired or is missing that repository.
  See Owner setup.
- **"refused: the mirror is public" or "could not confirm the mirror is private".** Nothing was pushed to that
  mirror. Make it private again, or fix the token, before the next run.
- **compat-tags: "has no tag … sync the fork first".** The release tested a version newer than the last sync. Run
  the sync for that repository, then re-run the release's `compat-tags` job. Tags it already created show as
  `present`.
- **compat-tags: "… is missing after the run".** GitHub accepted the request but the fork does not hold the tag on
  the tested commit. Check the token's Contents access on that fork and any tag rule there, then re-run the job.
- **compat-tags: "… certifies N package(s) but none resolved to a tag".** The tested-version source at the release
  tag listed none of the certified packages: the lockfile or the fixture pins changed shape. Fix the reader in
  `scripts/forks/lib.mjs` before re-running.

## A tagged copy of each tested version

When an SDK release publishes, the `compat-tags` job in [`release.yml`](../.github/workflows/release.yml) runs
[`scripts/forks/compat-tags.mjs`](../scripts/forks/compat-tags.mjs) `--apply`. It tags each fork at the version
that release tested, as `compat/<sdk version>`:

- **The tested version** is read from the release tag itself, from the source `testedVersionFrom` names in
  `forks.json` (one per registry; the manifest refuses any other):
  - **TypeScript:** `sdk-typescript/package-lock.json` at `sdk-typescript/v<version>`.
  - **Python:** `conformance/frameworks/pins.mjs`, that is, the install line `pins.mjs py` prints from the
    conformance fixtures at `sdk-python/v<version>`. CI installs exactly that line before the Python framework
    conformance and the live wrapper tests (`ci.yml`), so it is the version those tests ran against. The fixtures
    are the tag's; the pin rule is the checkout's. Pydantic AI is certified as `pydantic-ai-slim`, the distribution
    CI installs, which upstream releases at the same `v<version>` tag as `pydantic-ai`.
  - A package that the release did not install, or did not pin, gets no tag. The weekly `wrap-latest` run installs
    each framework's newest release and certifies nothing.
- **The commit** is the one that the upstream's own tag for that version names on our fork, such as
  `langchain@1.6.1` or `v7.50.0`. If a monorepo released its tested packages from different commits, each package
  gets `compat/<sdk version>/<package>` instead. That is the one departure from the ticket's single name. Git
  cannot hold both forms for one version, so a clash is a conflict.
- **Tags are lightweight and never move.** If a compat tag already exists on another commit, the run fails and
  creates nothing. It also fails when a tested version's upstream tag has not reached our fork yet, rather than
  skipping it quietly.
- **The run checks its own work.** After creating tags it reads every fork back and fails unless each tag the release
  certifies is there on the tested commit. It also fails when a release certifies packages but none resolves to a
  tag, so a reader that finds nothing never passes as "nothing to do".
- **Re-runs are safe.** A tag already on the tested commit shows as `present`. One that another run created in the
  meantime is accepted after the read-back. Re-run the release's `compat-tags` job after fixing a cause; it creates
  only what is still owed.
- **Without `FORK_SYNC_TOKEN`** the release job stays green with a warning listing every tag owed (see Owner setup).
  A conflict still fails: a token would not fix it.

To see the plan for a release, with no token needed:

```bash
node scripts/forks/compat-tags.mjs 1.0.0-rc.7 --registry npm
node scripts/forks/compat-tags.mjs 1.0.0-rc.7 --registry pypi
```

### Tags for 1.0.0-rc.4 (planned 2026-11-27, not pushed)

| Fork | Tag | Tested | Commit |
|---|---|---|---|
| `airprompter/langchainjs` | `compat/1.0.0-rc.4` | `langchain` 1.6.1, `@langchain/core` 1.3.4 (one release commit) | `bb1fe4deb9af41e287343b7ff6f2b68b4db81d27` |
| `airprompter/langgraphjs` | `compat/1.0.0-rc.4` | `@langchain/langgraph` 1.6.1 | `77294a35a56bfdb86e5952158bcb343fc3c41950` |
| `airprompter/openai-node` | `compat/1.0.0-rc.4` | `openai` 7.50.0 (installed through `@langchain/openai`; `wrapLive.test.ts` ran against it) | `42563fe08083ed7af6feba046063e3100fa7ef50` |
| `airprompter/anthropic-sdk-typescript` | `compat/1.0.0-rc.4` | `@anthropic-ai/sdk` 0.129.0 (installed through `@langchain/anthropic`; `wrapLive.test.ts` ran against it) | `bf2058689f845dfb10e59bd9ebeb5cb4e9318a9d` |

rc.4 has already shipped, so no release run will create these. Once the secret exists, create them with:

```bash
git fetch --tags
FORK_SYNC_TOKEN=… node scripts/forks/compat-tags.mjs 1.0.0-rc.4 --registry npm --apply
```

The other ten repositories get no `compat/1.0.0-rc.4` tag:

- **`vercel-ai`, `openai-agents-js` and `mastra`:** the release did not install `ai`, `@openai/agents` or
  `@mastra/core`.
- **The seven Python repositories:** rc.4's fixtures pinned no Python version, so no release certified them.

### Tags for 1.0.0-rc.7 (planned 2026-12-01, not pushed)

Neither rc.7 release run created a tag: `FORK_SYNC_TOKEN` was not set, and the Python run had no reader yet. With the
token, re-running each run's `compat-tags` job would now plan (`node scripts/forks/compat-tags.mjs 1.0.0-rc.7
--registry <npm|pypi>`):

| Fork | Tag | Tested | Commit |
|---|---|---|---|
| `airprompter/langchain` | `compat/1.0.0-rc.7/langchain` | `langchain` 1.4.8 | `5dcec1858191a6b54cd843dd8e54d856e2e007cc` |
| `airprompter/langchain` | `compat/1.0.0-rc.7/langchain-core` | `langchain-core` 1.7.4 (released from another commit) | `e936943647fe9bd9c4c24122ee3e1812ead82130` |
| `airprompter/langgraph` | `compat/1.0.0-rc.7` | `langgraph` 1.2.19 | `5bd231cbfd913e05ebc662f519eb9a655bc766df` |
| `airprompter/openai-agents-python` | `compat/1.0.0-rc.7` | `openai-agents` 0.24.0 | `17d994bd3045dae71acda676a4ef4762ed8ecd94` |
| `airprompter/pydantic-ai` | `compat/1.0.0-rc.7` | `pydantic-ai-slim` 2.65.0 | `a56a6d6f138d1e3a9c45a9697ea513bef47a6cea` |

The other eleven tested packages are blocked until their forks are synced ("sync the fork first"):

- **TypeScript (all eight):** `langchain` 1.6.8 and `@langchain/core` 1.5.1, `@langchain/langgraph` 1.7.5,
  `openai` 7.65.0, `@anthropic-ai/sdk` 1.14.0, `ai` 7.0.183, `@openai/agents` 0.22.0 and `@mastra/core` 1.86.0.
- **Python:** `openai` 3.60.0, `anthropic` 2.14.0 and `litellm` 1.111.0.

So the order is: add the token, run the sync, then re-run both rc.7 `compat-tags` jobs.

A Python pin that is a prerelease needs care: PyPI writes `0.24.0a7`, but upstreams tag `v0.24.0-alpha.7`, and
litellm tags `v1.112.0-rc.1`, `-stable` and `-nightly`. Such a pin finds no tag on the fork, so the run fails with
"sync the fork first" rather than tagging the wrong commit; the `tag` pattern then needs a version form of its own.

## Adding a framework

When a new framework joins the epic, take these steps in one PR:

1. Fork it into `airprompter`, or mirror it privately if its licence forbids redistribution. Turn off Actions,
   issues, the wiki and projects, and point the description at upstream.
2. Add the repository to `forks.json`, with `packages`, the upstream's tag pattern and `testedVersionFrom`
   (`sdk-typescript/package-lock.json` or `conformance/frameworks/pins.mjs`). A Python package is certified only
   once a `-py` fixture pins it.
3. Add the repository to `FORK_SYNC_TOKEN`'s repository list.
4. Add the name to the manifest test in `scripts/forks/lib.test.mjs`.
5. Run `node scripts/forks/sync.mjs --dry-run --only airprompter/<new>`, and put any floating tags it reports as
   moved under `ignoreTags` in the same PR.

The manifest test checks that every package names its registry's tested-version source.
