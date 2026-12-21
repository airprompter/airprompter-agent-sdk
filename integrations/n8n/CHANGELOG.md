# Changelog

`n8n-nodes-airprompter`, by version. The package has its own version, released by the tag `n8n/vX.Y.Z`
([Releasing](README.md#releasing)); the `n8n` job in `release.yml` refuses a tag without a `## X.Y.Z — <date>`
entry here. The SDK it is built on has its own [changelog](../../CHANGELOG.md). Format:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

## 0.2.1 — 2026-12-21

- **Built on `@airprompter/agent-sdk` 0.4.9** (was 0.4.8), pinned exactly, from npm. It speaks the same protocol, 0.4.8,
  and Get Prompt, Report Run, Rate Run and the trigger keep their fields and behaviour. From the SDK: a flush no longer
  reuses a telemetry segment's name when the clock steps back into a minute it already flushed, which could overwrite
  run counts already sent.
- **Upgrading from 0.1.0?** 0.2.0 was tagged but never published, so its notes below, **Breaking** included, apply too.

## 0.2.0 — 2026-12-13

Tagged, never published to npm: 0.2.1 replaces it.

- **Built on `@airprompter/agent-sdk` 0.4.8** (was 1.0.0-rc.6), pinned exactly, from npm. 0.4.8 is the first SDK
  release under the beta numbering and speaks protocol 0.4.8; rc.6 spoke protocol 4.5.0, the retired 4.x numbering,
  so 0.1.0 refuses (`protocol_unsupported`) every release from a deployment that serves the 0.4 protocol line.
  AirPrompter's hosted production serves protocol 0.4.8. **Breaking:** the node reads protocol
  0.4 releases only; a release sealed under the 4.x numbering is refused until AirPrompter reseals it. Upgrade from
  0.1.0.
- From the SDK (rc.7 through 0.4.8): a node that starts from its stored copy keeps serving that release for up to 60
  days after AirPrompter's root document expires or the release's signing key passes its `notAfter`, then stops
  (`/healthz` `grace_expired`) until a renewed root, or a release signed by a current key, arrives (AIR-2673; the
  production root expires on 2027-02-25).
  Get Prompt, Report Run, Rate Run and the trigger keep their fields and behaviour.
- Released from GitHub Actions with npm provenance (the `n8n` job in `release.yml`, tag `n8n/vX.Y.Z`), as n8n's
  verification requires.

## 0.1.0 — 2026-11-30

- First version on npm, published by hand (without provenance) so that npm could take a trusted publisher for the
  package. The AirPrompter node (Get Prompt, Report Run, Rate Run) and the AirPrompter Trigger, on
  `@airprompter/agent-sdk` 1.0.0-rc.6.
