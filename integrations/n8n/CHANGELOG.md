# Changelog

`n8n-nodes-airprompter`, by version. The package has its own version, released by the tag `n8n/vX.Y.Z`
([Releasing](README.md#releasing)); the `n8n` job in `release.yml` refuses a tag without a `## X.Y.Z — <date>`
entry here. The SDK it is built on has its own [changelog](../../CHANGELOG.md). Format:
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/).

## Unreleased

- Released from GitHub Actions with npm provenance (the `n8n` job in `release.yml`, tag `n8n/vX.Y.Z`), as n8n's
  verification requires.

## 0.1.0 — 2026-11-30

- First version on npm, published by hand (without provenance) so that npm could take a trusted publisher for the
  package. The AirPrompter node (Get Prompt, Report Run, Rate Run) and the AirPrompter Trigger, on
  `@airprompter/agent-sdk` 1.0.0-rc.6.
