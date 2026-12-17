// Shared driver pieces: concurrent writers that record acknowledged seqs, and a verifier.
import { createHash } from "node:crypto";

const PAYLOAD_BYTES = 1024; // must match src/worker.js
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sha256 = (s) => createHash("sha256").update(s).digest("hex");
export const expectedPayload = (seq) => {
  const head = `seq=${seq};`;
  return head + "x".repeat(PAYLOAD_BYTES - head.length);
};

// Fire writes from `concurrency` loops until stop() is called. A seq counts as acked
// only when the server answered 200 with {ok:true}; anything else is "unknown".
// Every 4th seq goes to the D1-shaped endpoint, the rest to the DO.
export function writers(base, { next, concurrency = 8, d1Every = 4 }) {
  const acked = { do: [], d1: [] };
  let errors = 0, stopped = false;
  const loop = async () => {
    while (!stopped) {
      const seq = next();
      const kind = seq % d1Every === d1Every - 1 ? "d1" : "do";
      try {
        const res = await fetch(`${base}${kind === "d1" ? "/d1/write" : "/write"}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ seq }),
        });
        const body = await res.json();
        if (res.status === 200 && body.ok === true && body.seq === seq) acked[kind].push(seq);
        else errors++;
      } catch {
        errors++;
      }
    }
  };
  const done = Promise.all(Array.from({ length: concurrency }, loop));
  return { acked, stop: async () => { stopped = true; await done; return { acked, errors }; } };
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> ${res.status} ${await res.text()}`);
  return res.json();
}

function checkRows(rows, acked) {
  const present = new Set();
  const torn = [];
  for (const r of rows) {
    present.add(r.seq);
    const exp = sha256(expectedPayload(r.seq));
    if (r.len !== PAYLOAD_BYTES || r.sha !== exp || sha256(r.payload) !== exp) torn.push(r.seq);
  }
  const lost = acked.filter((s) => !present.has(s));
  return { rows: rows.length, lost, torn };
}

// Verify every acknowledged seq is present and every row is intact.
export async function verify(base, ackedDo, ackedD1) {
  const t0 = performance.now();
  const d = await getJson(`${base}/dump`);
  const doRes = checkRows(d.rows, ackedDo);
  const d1 = await getJson(`${base}/d1/dump`);
  const d1Res = checkRows(d1.rows, ackedD1);
  return {
    dump_ms: Math.round(performance.now() - t0),
    do: { ...doRes, meta_count: d.count, count_matches: d.count === d.rows.length, integrity: d.integrity, db_bytes: d.db_bytes },
    d1: { ...d1Res, success: d1.success, first_count: d1.count, count_matches: d1.count === d1.rows.length },
    ticks: d.ticks,
    alarm: d.alarm,
  };
}

export async function waitReady(base, timeoutMs = 30_000) {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    try {
      if ((await fetch(`${base}/health`)).ok) return performance.now() - t0;
    } catch {}
    await sleep(5);
  }
  throw new Error(`not ready after ${timeoutMs}ms`);
}
