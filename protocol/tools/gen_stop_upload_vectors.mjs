/** The stop-upload vectors (AIR-2677): at `stop()`, every closed segment of the spool is offered to the receiver once,
 * and what it does not take stays on disk beside its manifest for the next start. No segment is ever lost because another
 * one's upload was slow, failed or was retried. Two failures in a row end the offer (the receiver is down), and so does a
 * hold, or a hold's retry-after still running at the stop (the receiver asked for nothing). Every expected answer is written here by hand, never computed by an
 * implementation under test.
 *
 * A case is a resident runtime with its own uploader. Each segment holds one run, told apart by its `latencyMs`, and
 * closes either `before` the stop (the windows are closed by hand) or `atStop` (`stop()` closes them), all in one
 * minute, in the order listed. With `inFlight`, an upload pass starts after the `before` segments close and waits at the
 * receiver until `stop()` has begun: it cannot see an `atStop` segment. `receiver` scripts the receiver's answer to each
 * attempt at a segment, in order (an attempt past the script is `ok`):
 *   - `ok`: stored and acknowledged;
 *   - `lost_response`: stored, then the connection drops before the answer (the runtime sees a network failure);
 *   - `failed`: 503, nothing stored;
 *   - `hold`: the receiver asks for nothing for 60 s (its answer to the grant request carries a retry-after), nothing
 *     sent. A hold comes before any byte is sent, so a case puts it only on the first segment, before the runtime holds a
 *     grant: a runner answers the grant request with a 60 s retry-after while the first segment's next answer is `hold`,
 *     and counts that attempt by the runtime's `upload_held`. The runner's clock does not move: a hold's 60 s outlast
 *     the case.
 * `expected.delivered` is every attempt the receiver stored, in order (a re-sent segment twice: the object key is the
 * segment's name, so the receiver keeps one); `expected.kept` is what is left in the spool when `stop()` returns, each
 * beside its manifest; `expected.afterRestart` is what a second runtime on the same state, started and stopped with a
 * receiver that answers `ok`, adds to `delivered`. Every segment is in `delivered` or in `kept`.
 *
 * Usage:
 *   $ node protocol/tools/gen_stop_upload_vectors.mjs [out.json]   # default: protocol/vectors/stop-upload.json
 */
import { writeFileSync } from "node:fs";

const segment = (label, latencyMs, closes) => ({ label, latencyMs, closes });
const c = (name, segments, receiver, expected, inFlight = false) => ({ name, segments, inFlight, receiver, expected });

const cases = [
  c("nothing in flight: the segment closed before stop() and the one stop() closes both go", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], {}, { delivered: ["s0", "s1"], kept: [], afterRestart: [] }),
  // QA's runtime on 1.0.0-rc.4: -0 arrived twice, -1 never.
  c("the first upload's answer is lost in a pass in flight at stop(): it is re-sent, and the segment stop() closes still goes", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], { s0: ["lost_response"] }, { delivered: ["s0", "s0", "s1"], kept: [], afterRestart: [] }, true),
  c("the first upload fails in the pass in flight and again at stop(): the second still goes, the first waits for the next start", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], { s0: ["failed", "failed"] }, { delivered: ["s1"], kept: ["s0"], afterRestart: ["s0"] }, true),
  c("a failure in the pass in flight does not hide the segments after it: all three go at stop()", [segment("s0", 11, "before"), segment("s1", 22, "before"), segment("s2", 33, "atStop")], { s0: ["failed"] }, { delivered: ["s0", "s1", "s2"], kept: [], afterRestart: [] }, true),
  c("nothing in flight, the first segment refused at stop(): the second still goes", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], { s0: ["failed"] }, { delivered: ["s1"], kept: ["s0"], afterRestart: ["s0"] }),
  c("every upload at stop() fails: nothing is lost, both wait for the next start", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], { s0: ["failed"], s1: ["failed"] }, { delivered: [], kept: ["s0", "s1"], afterRestart: ["s0", "s1"] }),
  c("two failures in a row at stop() end it: the third segment is not offered, and all three wait for the next start", [segment("s0", 11, "before"), segment("s1", 22, "before"), segment("s2", 33, "atStop")], { s0: ["failed"], s1: ["failed"] }, { delivered: [], kept: ["s0", "s1", "s2"], afterRestart: ["s0", "s1", "s2"] }),
  c("the receiver holds the pass in flight and would take the next attempt: stop() offers nothing inside the hold, both wait for the next start", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], { s0: ["hold"] }, { delivered: [], kept: ["s0", "s1"], afterRestart: ["s0", "s1"] }, true),
  c("the receiver holds at stop(): nothing is offered after the hold, both wait for the next start", [segment("s0", 11, "before"), segment("s1", 22, "atStop")], { s0: ["hold"] }, { delivered: [], kept: ["s0", "s1"], afterRestart: ["s0", "s1"] }),
];

const out = process.argv[2] ?? new URL("../vectors/stop-upload.json", import.meta.url).pathname;
const document = {
  description: "At stop(), every closed segment is offered to the receiver once, whatever an earlier failure's backoff, until a hold, a hold's retry-after still running, or two failures in a row; what does not go stays in the spool beside its manifest for the next start (AIR-2677, spool-format.md › Upload). Each case: the segments (one run each, told apart by latencyMs) and whether they close before stop() or at it, whether an upload pass is in flight at stop(), the receiver's answer to each attempt at a segment, and what was delivered, kept, and delivered after a restart. Run by both SDKs' stop-upload tests. Generated by protocol/tools/gen_stop_upload_vectors.mjs; every expected answer is written there by hand.",
  cases,
};
writeFileSync(out, `${JSON.stringify(document, null, 2)}\n`);
console.log(`${cases.length} cases → ${out}`);
