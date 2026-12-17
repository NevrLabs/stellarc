// workerd kill -9 durability test.
//   node driver/crash.mjs [iterations=60] [dataDir]
// Each iteration: start workerd -> (verify all previously acked seqs, intact rows, alarm resumed)
// -> fire concurrent writes -> SIGKILL workerd at a random point. A final clean restart verifies again.
import { spawn } from "node:child_process";
import { mkdirSync, openSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sleep, verify, waitReady, writers } from "./lib.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const iterations = Number(process.argv[2] ?? 60);
const dataDir = resolve(process.argv[3] ?? join(root, ".data", `crash-${Date.now()}`));
const port = Number(process.env.PORT ?? 18787);
const base = `http://127.0.0.1:${port}`;
const ALARM_MS = 200; // matches config.capnp
const KILL_MIN_MS = 20, KILL_MAX_MS = 1500;

// Spawn the real workerd binary (not the npm shim) so SIGKILL hits the storage process itself.
const bin = join(root, "node_modules/@cloudflare/workerd-linux-64/bin/workerd");
mkdirSync(dataDir, { recursive: true });
const log = openSync(join(dataDir, "..", `${dataDir.split("/").pop()}.workerd.log`), "a");

function start() {
  const p = spawn(bin, ["serve", join(root, "config.capnp"), "--directory-path", `do-disk=${dataDir}`,
    "--socket-addr", `http=127.0.0.1:${port}`], { stdio: ["ignore", log, log] });
  p.exited = new Promise((r) => p.once("exit", (code, sig) => r({ code, sig })));
  return p;
}

const all = { do: [], d1: [] };
let seq = 0, unknown = 0;
const iters = [];
const fail = (it, msg) => { it.failures.push(msg); };

async function check(it, readyAt) {
  // Do not touch the DO until the alarm has had 3 periods to fire on its own after restart.
  await sleep(3 * ALARM_MS);
  const v = await verify(base, all.do, all.d1);
  it.dump_ms = v.dump_ms;
  it.rows_do = v.do.rows; it.rows_d1 = v.d1.rows;
  it.lost_do = v.do.lost.length; it.lost_d1 = v.d1.lost.length;
  it.torn_do = v.do.torn.length; it.torn_d1 = v.d1.torn.length;
  it.integrity = v.do.integrity;
  it.alarm_resumed = v.ticks.last !== null && v.ticks.last >= readyAt;
  it.ticks = v.ticks.n;
  if (it.lost_do || it.lost_d1) fail(it, `LOST do=${v.do.lost.slice(0, 20)} d1=${v.d1.lost.slice(0, 20)}`);
  if (it.torn_do || it.torn_d1) fail(it, `TORN do=${v.do.torn.slice(0, 20)} d1=${v.d1.torn.slice(0, 20)}`);
  if (!v.do.count_matches) fail(it, `META count ${v.do.meta_count} != rows ${v.do.rows}`);
  if (!v.d1.count_matches) fail(it, `D1 count ${v.d1.first_count} != rows ${v.d1.rows}`);
  if (v.do.integrity !== "ok") fail(it, `INTEGRITY ${v.do.integrity}`);
  if (!it.alarm_resumed) fail(it, `ALARM not resumed: last=${v.ticks.last} readyAt=${readyAt} alarm=${v.alarm}`);
}

for (let i = 0; i <= iterations; i++) {
  const it = { i, failures: [] };
  const t0 = performance.now();
  const p = start();
  await waitReady(base);
  it.ready_ms = Math.round(performance.now() - t0); // spawn -> /health 200
  const readyAt = Date.now();
  if (i === 0) await fetch(`${base}/alarm/start`, { method: "POST" });
  else await check(it, readyAt);

  if (i === iterations) {
    // Final round: clean shutdown, no kill.
    p.kill("SIGTERM");
    it.exit = await p.exited;
  } else {
    const w = writers(base, { next: () => seq++, concurrency: 8 });
    it.kill_after_ms = KILL_MIN_MS + Math.floor(Math.random() * (KILL_MAX_MS - KILL_MIN_MS));
    await sleep(it.kill_after_ms);
    p.kill("SIGKILL");
    const { acked, errors } = await w.stop();
    it.exit = await p.exited;
    all.do.push(...acked.do); all.d1.push(...acked.d1);
    it.acked = acked.do.length + acked.d1.length; it.unacked = errors; unknown += errors;
  }
  iters.push(it);
  console.log(JSON.stringify(it));
}

const checked = iters.filter((x) => x.i > 0);
const ready = checked.map((x) => x.ready_ms).sort((a, b) => a - b);
const summary = {
  iterations_killed: iterations,
  data_dir: dataDir,
  acked_total: all.do.length + all.d1.length,
  acked_do: all.do.length,
  acked_d1: all.d1.length,
  unacked_inflight_at_kill: unknown,
  lost_total_final: (checked.at(-1)?.lost_do ?? 0) + (checked.at(-1)?.lost_d1 ?? 0),
  max_lost_any_iteration: Math.max(...checked.map((x) => x.lost_do + x.lost_d1)),
  torn_any_iteration: Math.max(...checked.map((x) => x.torn_do + x.torn_d1)),
  integrity_not_ok: checked.filter((x) => x.integrity !== "ok").length,
  alarm_not_resumed: checked.filter((x) => !x.alarm_resumed).map((x) => x.i),
  ready_ms: { min: ready[0], p50: ready[Math.floor(ready.length / 2)], max: ready.at(-1) },
  max_dump_ms: Math.max(...checked.map((x) => x.dump_ms)),
  final_rows: { do: checked.at(-1)?.rows_do, d1: checked.at(-1)?.rows_d1 },
  failing_iterations: checked.filter((x) => x.failures.length).map((x) => ({ i: x.i, failures: x.failures })),
};
console.log("SUMMARY " + JSON.stringify(summary, null, 2));
console.log(summary.failing_iterations.length ? "CRASH FAIL" : "CRASH PASS");
process.exit(summary.failing_iterations.length ? 1 : 0);
