# Golden snapshots

What a running `airprompter-agent-sdk` server must answer, for a live check to
compare against byte for byte. `test/registry.test.ts` holds the server to
them; `UPDATE_SNAPSHOT=1 npm test` rewrites them after a deliberate change,
which then shows up in review.

## `tools-list.json`

From the `tools` array of a `tools/list` result, in the order the server
returns them (the registry order):

1. Keep, per tool, exactly these keys, in this order: `name`, `title`,
   `description`, `inputSchema`, `outputSchema`, `annotations`. Drop every
   other key (`_meta`, `icons`, `execution`, …). A key whose value is absent
   is left out (as `JSON.stringify` drops `undefined`).
2. From `inputSchema` and `outputSchema`, remove the top-level `$schema` key
   (the MCP SDK's JSON Schema dialect, asserted separately to be
   `https://json-schema.org/draft/2020-12/schema`). Every other key keeps the
   order the server sent it in.
3. Serialise with `JSON.stringify(value, null, 2)` (two-space indent, `\n`
   line ends, non-ASCII characters written as themselves, not `\u` escapes),
   then append one `\n`.

## `instructions.txt`

The `instructions` string of the `initialize` result (2025 handshake) or of
`server/discover` (2026-07-28), exactly as sent, followed by one `\n`. Nothing
else is changed: no trimming, no line-end conversion.
