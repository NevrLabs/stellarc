// Same driver against any running instance (wrangler dev, workerd, deployed Cloudflare):
//   node driver/parity.mjs <base-url> [writes=400]
// Writes concurrently, then asserts every acked seq is present + intact and the alarm ticks.
import { sleep, verify, waitReady, writers } from "./lib.mjs";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const total = Number(process.argv[3] ?? 400);
const seqBase = Number(process.env.SEQ_BASE ?? 0);

await waitReady(base, 60_000);
const start = await (await fetch(`${base}/alarm/start`, { method: "POST" })).json();
let seq = seqBase;
const t0 = performance.now();
const w = writers(base, { next: () => seq++, concurrency: 8 });
while (seq < seqBase + total) await sleep(5);
const { acked, errors } = await w.stop();
const writeMs = performance.now() - t0;
const v1 = await verify(base, acked.do, acked.d1);
await sleep(1500); // alarm (200 ms) must keep appending ticks
const v2 = await verify(base, acked.do, acked.d1);

const summary = {
  base,
  alarm_start: start,
  acked_do: acked.do.length,
  acked_d1: acked.d1.length,
  errors,
  writes_per_s: Math.round(((acked.do.length + acked.d1.length) / writeMs) * 1000),
  do: { rows: v1.do.rows, lost: v1.do.lost.length, torn: v1.do.torn.length, count_matches: v1.do.count_matches, integrity: v1.do.integrity },
  d1: { rows: v1.d1.rows, lost: v1.d1.lost.length, torn: v1.d1.torn.length, success: v1.d1.success, count_matches: v1.d1.count_matches },
  ticks_before: v1.ticks,
  ticks_after_1500ms: v2.ticks,
  alarm_advancing: v2.ticks.n > v1.ticks.n,
};
console.log(JSON.stringify(summary, null, 2));
const pass = errors === 0 && summary.do.lost === 0 && summary.do.torn === 0 && summary.d1.lost === 0 &&
  summary.d1.torn === 0 && summary.do.count_matches && summary.d1.count_matches && summary.alarm_advancing;
console.log(pass ? "PARITY PASS" : "PARITY FAIL");
process.exit(pass ? 0 : 1);
