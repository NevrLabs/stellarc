# workerd DO durability spike — RESULTS

Question: can ONE codebase run on Cloudflare (managed) and open-source workerd (BYOC), and is
workerd's SQLite-backed Durable Object storage on `localDisk` durable enough to host a workflow
engine, a queue and a secret vault on a single BYOC node?

All runs: fxbuilder (`fxcompute-01`), 2026-12-17. Every number below is copied from the raw files
in [`results/`](results/); nothing is estimated.

## Versions (`results/versions.txt`)

```
host: fxcompute-01 linux 6.1.0-57-amd64 4cpu 7G glibc=2.36 fs=ext4
workerd binary: workerd 2026-12-10 v8 16.0.141.12 (npm workerd@1.20261210.1)
wrangler: 4.175.0  miniflare: 5.20261210.1  wrangler's workerd dep: 1.20261210.1
node (drivers + crash loop): v22.12.0  node (wrangler, private .tools): v22.21.1  npm: 10.9.0
strace (fsync probe, user-space extract of Debian pkg): strace -- version 6.1
```

- Same workerd build on both sides: standalone `workerd@1.20261210.1` and the one wrangler 4.175.0
  pins for `wrangler dev` (via miniflare 5.20261210.1).
- wrangler 4.175.0 refuses Node < 22.19 (`Wrangler requires at least Node.js v22.19.0`, see
  `results/phase2.out`); fxbuilder's system node is 22.12.0, so wrangler ran on a private,
  checksum-verified Node v22.21.1 under `.tools/` (phase3). The drivers and crash loop run on 22.12.0.
- Pins: `package.json` exact versions + `package-lock.json`. Compatibility date `2026-12-01` on both.

## What was built

| File | Role |
|------|------|
| `src/worker.js` | The ONE app source. Worker + `Log` DO (`ctx.storage.sql`). `POST /write {seq}` inserts a 1 KiB payload + sha256 and bumps a `meta.count` row in the same `transactionSync`, then `await ctx.storage.sync()` before answering 200. `GET /dump`, `POST /alarm/start`, alarm appends a `ticks` row every `env.ALARM_MS`. `POST /d1/write` + `GET /d1/dump` use `env.DB.prepare().bind().run()/.all()/.first()`. Bindings only via `env`; no deploy-mode branching. |
| `wrangler.jsonc` | Cloudflare config: DO (`new_sqlite_classes`), D1 `DB`, var `ALARM_MS`. |
| `config.capnp` | workerd config for the same `src/worker.js`: DO on `localDisk` (`do-disk` disk service), `ALARM_MS` text binding, and `DB` as a `wrapped` binding over workerd's built-in `cloudflare-internal:d1-api` module whose `fetcher` is `workerd/d1-shim.js`. |
| `workerd/d1-shim.js` | BYOC D1 backend (~60 lines): answers D1's HTTP protocol (`/query`, `/execute`, `resultsFormat`) from a DO's SQLite, batch = one transaction, `sync()` before reply. The miniflare pattern without miniflare. |
| `driver/lib.mjs`, `driver/parity.mjs`, `driver/crash.mjs` | Concurrent writers (8 loops, every 4th seq to D1), verifier (every acked seq present, recompute sha256 of every row, `meta.count == rows`, `PRAGMA quick_check`, alarm ticks), kill -9 loop. |
| `scripts/phase1..3.sh`, `scripts/phase4-cloudflare.sh`, `scripts/versions.sh` | Exactly what ran on fxbuilder. |

## Commands

```bash
# from Terminus: sync the self-contained package to fxbuilder, run the phases there
rsync -a --exclude node_modules --exclude .data --exclude .tools --exclude results \
  spikes/workerd-do-durability/ fxbuilder-lan:ci/workerd-do-durability/
ssh fxbuilder-lan 'bash ~/ci/workerd-do-durability/scripts/phase1.sh'  # npm install --prefix $PWD, smoke, parity on workerd
ssh fxbuilder-lan 'bash ~/ci/workerd-do-durability/scripts/phase2.sh'  # crash loop (60 kills) + offline integrity_check
ssh fxbuilder-lan 'bash ~/ci/workerd-do-durability/scripts/phase3.sh'  # private Node 22.21.1, fsync probe, wrangler dev parity, whoami
# token + account id on stdin only, see §3
printf '%s\n%s\n' "$CLOUDFLARE_API_TOKEN" <account-id> | ssh fxbuilder-lan 'bash ~/ci/workerd-do-durability/scripts/phase4-cloudflare.sh'

# the underlying invocations
workerd serve config.capnp --directory-path do-disk=$PWD/.data/crash --socket-addr http=127.0.0.1:18787
node driver/crash.mjs 60 $PWD/.data/crash
wrangler dev --ip 127.0.0.1 --port 18789 --persist-to .data/wrangler
node driver/parity.mjs http://127.0.0.1:18789 400
```

## 1. workerd kill -9 crash test — PASS

Loop (`driver/crash.mjs`): spawn the real `workerd` binary (not the npm shim, so SIGKILL hits the
storage process) → wait for `/health` → wait 3 alarm periods WITHOUT touching the DO → verify →
8 concurrent writers → `SIGKILL` at a uniformly random 20–1500 ms → record acked seqs → repeat.
Iteration 60 is a final clean restart + verify + SIGTERM.

| Metric | Result |
|--------|--------|
| kill -9 iterations | **60** |
| acknowledged writes | **16,327** (12,246 DO + 4,081 via D1 shim) |
| acknowledged-but-lost | **0** (checked after every restart, not only at the end) |
| torn rows (sha256 / length mismatch) | **0** |
| torn transactions (`meta.count != COUNT(*)`) | **0** |
| `PRAGMA quick_check` (live, every restart) | `ok` 60/60 |
| offline `PRAGMA integrity_check` (workerd stopped, python sqlite3) | `ok` on all 4 files, journal_mode `wal` |
| alarm resumed after restart (tick with `at >= ready time`, DO not touched first) | **60/60** |
| restart time, spawn → `/health` 200 | min 50 / p50 57 / **max 90 ms** (cold first start: 114 ms) |
| writes in flight at kill (outcome unknown, allowed either way) | 450 |
| max `/dump` latency (16 MB DB, full payload dump) | 1,545 ms |

Durability is to the disk, not just the page cache: under strace, 400 acked writes + alarm ticks
produced **478 `fsync` calls** (`results/fsync-probe.txt`) — about one per committed transaction
(SQLite WAL, synchronous commits). kill -9 alone cannot prove that, since the page cache survives a
process kill; the fsync count is what suggests power-loss durability. **Power loss / kernel panic
was NOT tested** (no VM power-cut harness).

Throughput with that per-commit fsync, 8 concurrent clients, one DO, this box (ext4 on a VM disk):
**188 writes/s** (`results/parity-workerd.txt`); 73/s under strace.

<details><summary>Raw: results/crash-workerd.txt (all 61 iteration lines + summary)</summary>

```
{"i":0,"failures":[],"ready_ms":114,"kill_after_ms":1232,"exit":{"code":null,"sig":"SIGKILL"},"acked":161,"unacked":8}
{"i":1,"failures":[],"ready_ms":90,"dump_ms":61,"rows_do":125,"rows_d1":40,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":8,"kill_after_ms":818,"exit":{"code":null,"sig":"SIGKILL"},"acked":225,"unacked":8}
{"i":2,"failures":[],"ready_ms":60,"dump_ms":31,"rows_do":297,"rows_d1":97,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":15,"kill_after_ms":1202,"exit":{"code":null,"sig":"SIGKILL"},"acked":405,"unacked":6}
{"i":3,"failures":[],"ready_ms":51,"dump_ms":36,"rows_do":603,"rows_d1":198,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":23,"kill_after_ms":832,"exit":{"code":null,"sig":"SIGKILL"},"acked":329,"unacked":8}
{"i":4,"failures":[],"ready_ms":53,"dump_ms":71,"rows_do":852,"rows_d1":280,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":30,"kill_after_ms":824,"exit":{"code":null,"sig":"SIGKILL"},"acked":292,"unacked":7}
{"i":5,"failures":[],"ready_ms":55,"dump_ms":72,"rows_do":1072,"rows_d1":354,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":37,"kill_after_ms":64,"exit":{"code":null,"sig":"SIGKILL"},"acked":21,"unacked":7}
{"i":6,"failures":[],"ready_ms":61,"dump_ms":74,"rows_do":1089,"rows_d1":359,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":41,"kill_after_ms":1423,"exit":{"code":null,"sig":"SIGKILL"},"acked":436,"unacked":6}
{"i":7,"failures":[],"ready_ms":82,"dump_ms":63,"rows_do":1416,"rows_d1":468,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":52,"kill_after_ms":926,"exit":{"code":null,"sig":"SIGKILL"},"acked":239,"unacked":5}
{"i":8,"failures":[],"ready_ms":82,"dump_ms":111,"rows_do":1595,"rows_d1":528,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":59,"kill_after_ms":1183,"exit":{"code":null,"sig":"SIGKILL"},"acked":446,"unacked":8}
{"i":9,"failures":[],"ready_ms":54,"dump_ms":87,"rows_do":1931,"rows_d1":640,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":67,"kill_after_ms":1249,"exit":{"code":null,"sig":"SIGKILL"},"acked":453,"unacked":8}
{"i":10,"failures":[],"ready_ms":56,"dump_ms":181,"rows_do":2274,"rows_d1":753,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":77,"kill_after_ms":299,"exit":{"code":null,"sig":"SIGKILL"},"acked":131,"unacked":8}
{"i":11,"failures":[],"ready_ms":53,"dump_ms":99,"rows_do":2376,"rows_d1":787,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":82,"kill_after_ms":1101,"exit":{"code":null,"sig":"SIGKILL"},"acked":442,"unacked":8}
{"i":12,"failures":[],"ready_ms":82,"dump_ms":193,"rows_do":2710,"rows_d1":897,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":90,"kill_after_ms":1251,"exit":{"code":null,"sig":"SIGKILL"},"acked":408,"unacked":8}
{"i":13,"failures":[],"ready_ms":57,"dump_ms":162,"rows_do":3019,"rows_d1":999,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":99,"kill_after_ms":404,"exit":{"code":null,"sig":"SIGKILL"},"acked":172,"unacked":5}
{"i":14,"failures":[],"ready_ms":54,"dump_ms":150,"rows_do":3148,"rows_d1":1042,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":105,"kill_after_ms":655,"exit":{"code":null,"sig":"SIGKILL"},"acked":199,"unacked":8}
{"i":15,"failures":[],"ready_ms":55,"dump_ms":121,"rows_do":3301,"rows_d1":1093,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":112,"kill_after_ms":677,"exit":{"code":null,"sig":"SIGKILL"},"acked":185,"unacked":8}
{"i":16,"failures":[],"ready_ms":59,"dump_ms":212,"rows_do":3441,"rows_d1":1140,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":119,"kill_after_ms":848,"exit":{"code":null,"sig":"SIGKILL"},"acked":204,"unacked":8}
{"i":17,"failures":[],"ready_ms":51,"dump_ms":135,"rows_do":3595,"rows_d1":1191,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":127,"kill_after_ms":295,"exit":{"code":null,"sig":"SIGKILL"},"acked":106,"unacked":8}
{"i":18,"failures":[],"ready_ms":54,"dump_ms":258,"rows_do":3676,"rows_d1":1218,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":132,"kill_after_ms":780,"exit":{"code":null,"sig":"SIGKILL"},"acked":169,"unacked":8}
{"i":19,"failures":[],"ready_ms":80,"dump_ms":132,"rows_do":3804,"rows_d1":1260,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":140,"kill_after_ms":1085,"exit":{"code":null,"sig":"SIGKILL"},"acked":348,"unacked":8}
{"i":20,"failures":[],"ready_ms":53,"dump_ms":181,"rows_do":4066,"rows_d1":1348,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":149,"kill_after_ms":628,"exit":{"code":null,"sig":"SIGKILL"},"acked":277,"unacked":8}
{"i":21,"failures":[],"ready_ms":52,"dump_ms":164,"rows_do":4274,"rows_d1":1418,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":156,"kill_after_ms":412,"exit":{"code":null,"sig":"SIGKILL"},"acked":159,"unacked":8}
{"i":22,"failures":[],"ready_ms":56,"dump_ms":213,"rows_do":4397,"rows_d1":1458,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":162,"kill_after_ms":1004,"exit":{"code":null,"sig":"SIGKILL"},"acked":420,"unacked":8}
{"i":23,"failures":[],"ready_ms":55,"dump_ms":207,"rows_do":4714,"rows_d1":1563,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":171,"kill_after_ms":1023,"exit":{"code":null,"sig":"SIGKILL"},"acked":435,"unacked":8}
{"i":24,"failures":[],"ready_ms":52,"dump_ms":209,"rows_do":5043,"rows_d1":1672,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":180,"kill_after_ms":650,"exit":{"code":null,"sig":"SIGKILL"},"acked":231,"unacked":8}
{"i":25,"failures":[],"ready_ms":62,"dump_ms":252,"rows_do":5218,"rows_d1":1730,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":187,"kill_after_ms":1261,"exit":{"code":null,"sig":"SIGKILL"},"acked":518,"unacked":8}
{"i":26,"failures":[],"ready_ms":51,"dump_ms":207,"rows_do":5610,"rows_d1":1859,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":197,"kill_after_ms":384,"exit":{"code":null,"sig":"SIGKILL"},"acked":143,"unacked":8}
{"i":27,"failures":[],"ready_ms":57,"dump_ms":212,"rows_do":5719,"rows_d1":1895,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":203,"kill_after_ms":1156,"exit":{"code":null,"sig":"SIGKILL"},"acked":566,"unacked":8}
{"i":28,"failures":[],"ready_ms":54,"dump_ms":199,"rows_do":6146,"rows_d1":2038,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":213,"kill_after_ms":963,"exit":{"code":null,"sig":"SIGKILL"},"acked":449,"unacked":8}
{"i":29,"failures":[],"ready_ms":59,"dump_ms":244,"rows_do":6484,"rows_d1":2150,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":221,"kill_after_ms":792,"exit":{"code":null,"sig":"SIGKILL"},"acked":348,"unacked":8}
{"i":30,"failures":[],"ready_ms":61,"dump_ms":267,"rows_do":6746,"rows_d1":2237,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":229,"kill_after_ms":1127,"exit":{"code":null,"sig":"SIGKILL"},"acked":392,"unacked":8}
{"i":31,"failures":[],"ready_ms":64,"dump_ms":262,"rows_do":7041,"rows_d1":2335,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":239,"kill_after_ms":943,"exit":{"code":null,"sig":"SIGKILL"},"acked":413,"unacked":8}
{"i":32,"failures":[],"ready_ms":64,"dump_ms":285,"rows_do":7354,"rows_d1":2438,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":248,"kill_after_ms":131,"exit":{"code":null,"sig":"SIGKILL"},"acked":21,"unacked":8}
{"i":33,"failures":[],"ready_ms":55,"dump_ms":279,"rows_do":7373,"rows_d1":2443,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":253,"kill_after_ms":487,"exit":{"code":null,"sig":"SIGKILL"},"acked":124,"unacked":8}
{"i":34,"failures":[],"ready_ms":62,"dump_ms":263,"rows_do":7466,"rows_d1":2474,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":259,"kill_after_ms":800,"exit":{"code":null,"sig":"SIGKILL"},"acked":244,"unacked":8}
{"i":35,"failures":[],"ready_ms":50,"dump_ms":341,"rows_do":7650,"rows_d1":2535,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":267,"kill_after_ms":360,"exit":{"code":null,"sig":"SIGKILL"},"acked":132,"unacked":8}
{"i":36,"failures":[],"ready_ms":56,"dump_ms":290,"rows_do":7750,"rows_d1":2568,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":273,"kill_after_ms":483,"exit":{"code":null,"sig":"SIGKILL"},"acked":129,"unacked":8}
{"i":37,"failures":[],"ready_ms":57,"dump_ms":514,"rows_do":7849,"rows_d1":2602,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":280,"kill_after_ms":738,"exit":{"code":null,"sig":"SIGKILL"},"acked":186,"unacked":8}
{"i":38,"failures":[],"ready_ms":56,"dump_ms":400,"rows_do":7990,"rows_d1":2649,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":288,"kill_after_ms":1101,"exit":{"code":null,"sig":"SIGKILL"},"acked":432,"unacked":5}
{"i":39,"failures":[],"ready_ms":90,"dump_ms":355,"rows_do":8314,"rows_d1":2757,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":298,"kill_after_ms":916,"exit":{"code":null,"sig":"SIGKILL"},"acked":415,"unacked":8}
{"i":40,"failures":[],"ready_ms":58,"dump_ms":340,"rows_do":8628,"rows_d1":2861,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":307,"kill_after_ms":726,"exit":{"code":null,"sig":"SIGKILL"},"acked":328,"unacked":8}
{"i":41,"failures":[],"ready_ms":52,"dump_ms":285,"rows_do":8876,"rows_d1":2944,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":315,"kill_after_ms":134,"exit":{"code":null,"sig":"SIGKILL"},"acked":37,"unacked":7}
{"i":42,"failures":[],"ready_ms":61,"dump_ms":450,"rows_do":8905,"rows_d1":2953,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":320,"kill_after_ms":779,"exit":{"code":null,"sig":"SIGKILL"},"acked":226,"unacked":8}
{"i":43,"failures":[],"ready_ms":67,"dump_ms":297,"rows_do":9075,"rows_d1":3010,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":329,"kill_after_ms":825,"exit":{"code":null,"sig":"SIGKILL"},"acked":356,"unacked":8}
{"i":44,"failures":[],"ready_ms":53,"dump_ms":420,"rows_do":9343,"rows_d1":3099,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":337,"kill_after_ms":131,"exit":{"code":null,"sig":"SIGKILL"},"acked":54,"unacked":8}
{"i":45,"failures":[],"ready_ms":54,"dump_ms":395,"rows_do":9386,"rows_d1":3112,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":343,"kill_after_ms":270,"exit":{"code":null,"sig":"SIGKILL"},"acked":48,"unacked":2}
{"i":46,"failures":[],"ready_ms":54,"dump_ms":403,"rows_do":9423,"rows_d1":3124,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":349,"kill_after_ms":723,"exit":{"code":null,"sig":"SIGKILL"},"acked":332,"unacked":8}
{"i":47,"failures":[],"ready_ms":51,"dump_ms":326,"rows_do":9673,"rows_d1":3207,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":357,"kill_after_ms":679,"exit":{"code":null,"sig":"SIGKILL"},"acked":332,"unacked":6}
{"i":48,"failures":[],"ready_ms":57,"dump_ms":498,"rows_do":9922,"rows_d1":3290,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":365,"kill_after_ms":1150,"exit":{"code":null,"sig":"SIGKILL"},"acked":321,"unacked":4}
{"i":49,"failures":[],"ready_ms":65,"dump_ms":445,"rows_do":10164,"rows_d1":3370,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":375,"kill_after_ms":1119,"exit":{"code":null,"sig":"SIGKILL"},"acked":479,"unacked":8}
{"i":50,"failures":[],"ready_ms":68,"dump_ms":401,"rows_do":10527,"rows_d1":3491,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":385,"kill_after_ms":57,"exit":{"code":null,"sig":"SIGKILL"},"acked":20,"unacked":8}
{"i":51,"failures":[],"ready_ms":57,"dump_ms":396,"rows_do":10545,"rows_d1":3497,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":390,"kill_after_ms":554,"exit":{"code":null,"sig":"SIGKILL"},"acked":228,"unacked":8}
{"i":52,"failures":[],"ready_ms":82,"dump_ms":1545,"rows_do":10717,"rows_d1":3554,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":395,"kill_after_ms":799,"exit":{"code":null,"sig":"SIGKILL"},"acked":363,"unacked":8}
{"i":53,"failures":[],"ready_ms":60,"dump_ms":446,"rows_do":10990,"rows_d1":3645,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":404,"kill_after_ms":1449,"exit":{"code":null,"sig":"SIGKILL"},"acked":377,"unacked":7}
{"i":54,"failures":[],"ready_ms":54,"dump_ms":415,"rows_do":11274,"rows_d1":3739,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":415,"kill_after_ms":67,"exit":{"code":null,"sig":"SIGKILL"},"acked":0,"unacked":8}
{"i":55,"failures":[],"ready_ms":62,"dump_ms":397,"rows_do":11275,"rows_d1":3739,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":420,"kill_after_ms":1023,"exit":{"code":null,"sig":"SIGKILL"},"acked":302,"unacked":8}
{"i":56,"failures":[],"ready_ms":57,"dump_ms":428,"rows_do":11504,"rows_d1":3815,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":429,"kill_after_ms":584,"exit":{"code":null,"sig":"SIGKILL"},"acked":185,"unacked":8}
{"i":57,"failures":[],"ready_ms":60,"dump_ms":506,"rows_do":11644,"rows_d1":3862,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":437,"kill_after_ms":509,"exit":{"code":null,"sig":"SIGKILL"},"acked":179,"unacked":8}
{"i":58,"failures":[],"ready_ms":53,"dump_ms":438,"rows_do":11782,"rows_d1":3907,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":444,"kill_after_ms":1004,"exit":{"code":null,"sig":"SIGKILL"},"acked":329,"unacked":8}
{"i":59,"failures":[],"ready_ms":66,"dump_ms":494,"rows_do":12030,"rows_d1":3990,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":454,"kill_after_ms":932,"exit":{"code":null,"sig":"SIGKILL"},"acked":426,"unacked":7}
{"i":60,"failures":[],"ready_ms":53,"dump_ms":500,"rows_do":12351,"rows_d1":4096,"lost_do":0,"lost_d1":0,"torn_do":0,"torn_d1":0,"integrity":"ok","alarm_resumed":true,"ticks":464,"exit":{"code":0,"sig":null}}
SUMMARY {
  "iterations_killed": 60,
  "data_dir": "/home/rpw/ci/workerd-do-durability/.data/crash",
  "acked_total": 16327,
  "acked_do": 12246,
  "acked_d1": 4081,
  "unacked_inflight_at_kill": 450,
  "lost_total_final": 0,
  "max_lost_any_iteration": 0,
  "torn_any_iteration": 0,
  "integrity_not_ok": 0,
  "alarm_not_resumed": [],
  "ready_ms": {
    "min": 50,
    "p50": 57,
    "max": 90
  },
  "max_dump_ms": 1545,
  "final_rows": {
    "do": 12351,
    "d1": 4096
  },
  "failing_iterations": []
}
CRASH PASS
crash exit=0
```
</details>

```
== offline sqlite integrity_check (workerd stopped)
.data/crash/stellarc-spike-durability-d1/885a1a21d6868465807b0128695a91e6930e2b896a6b41396f34d0c45ca81fa5.sqlite ok wal
.data/crash/stellarc-spike-durability-d1/metadata.sqlite ok wal
.data/crash/stellarc-spike-durability-log/61ca09aa51f71f45da49cfa708b0d76f3d41ab6978fc01cc1ba95ab76a9446fc.sqlite ok wal
.data/crash/stellarc-spike-durability-log/metadata.sqlite ok wal
.data/crash/stellarc-spike-durability-d1/:
total 5564
drwxr-xr-x 2 rpw rpw    4096 Dec 17 13:57 .
drwxr-xr-x 4 rpw rpw    4096 Dec 17 13:56 ..
-rw-r--r-- 1 rpw rpw 5615616 Dec 17 13:57 885a1a21d6868465807b0128695a91e6930e2b896a6b41396f34d0c45ca81fa5.sqlite
-rw-r--r-- 1 rpw rpw   32768 Dec 17 13:57 885a1a21d6868465807b0128695a91e6930e2b896a6b41396f34d0c45ca81fa5.sqlite-shm
-rw-r--r-- 1 rpw rpw       0 Dec 17 13:57 885a1a21d6868465807b0128695a91e6930e2b896a6b41396f34d0c45ca81fa5.sqlite-wal
-rw-r--r-- 1 rpw rpw    8192 Dec 17 13:57 metadata.sqlite
-rw-r--r-- 1 rpw rpw   32768 Dec 17 13:57 metadata.sqlite-shm
-rw-r--r-- 1 rpw rpw       0 Dec 17 13:57 metadata.sqlite-wal

.data/crash/stellarc-spike-durability-log/:
total 16664
drwxr-xr-x 2 rpw rpw     4096 Dec 17 13:57 .
drwxr-xr-x 4 rpw rpw     4096 Dec 17 13:56 ..
-rw-r--r-- 1 rpw rpw 16977920 Dec 17 13:57 61ca09aa51f71f45da49cfa708b0d76f3d41ab6978fc01cc1ba95ab76a9446fc.sqlite
-rw-r--r-- 1 rpw rpw    32768 Dec 17 13:57 61ca09aa51f71f45da49cfa708b0d76f3d41ab6978fc01cc1ba95ab76a9446fc.sqlite-shm
-rw-r--r-- 1 rpw rpw        0 Dec 17 13:57 61ca09aa51f71f45da49cfa708b0d76f3d41ab6978fc01cc1ba95ab76a9446fc.sqlite-wal
-rw-r--r-- 1 rpw rpw     8192 Dec 17 13:57 metadata.sqlite
-rw-r--r-- 1 rpw rpw    32768 Dec 17 13:57 metadata.sqlite-shm
-rw-r--r-- 1 rpw rpw        0 Dec 17 13:57 metadata.sqlite-wal
```

## 2. Same source on `wrangler dev` (local Cloudflare runtime) — PASS

Same `src/worker.js`, `wrangler.jsonc`, same `parity.mjs` driver (no kill test there, as specified).
D1 here is miniflare's real local D1; DO is miniflare's SQLite DO.

```
{
  "base": "http://127.0.0.1:18789",
  "alarm_start": {
    "ok": true,
    "alarm_ms": 200
  },
  "acked_do": 300,
  "acked_d1": 100,
  "errors": 0,
  "writes_per_s": 84,
  "do": {
    "rows": 300,
    "lost": 0,
    "torn": 0,
    "count_matches": true,
    "integrity": "ok"
  },
  "d1": {
    "rows": 100,
    "lost": 0,
    "torn": 0,
    "success": true,
    "count_matches": true
  },
  "ticks_before": {
    "n": 17,
    "last": 1797516037384
  },
  "ticks_after_1500ms": {
    "n": 25,
    "last": 1797516038995
  },
  "alarm_advancing": true
}
PARITY PASS
parity exit=0
```

Same driver against workerd + D1 shim (phase1):

```
{
  "base": "http://127.0.0.1:18788",
  "alarm_start": {
    "ok": true,
    "alarm_ms": 200
  },
  "acked_do": 300,
  "acked_d1": 100,
  "errors": 0,
  "writes_per_s": 188,
  "do": {
    "rows": 301,
    "lost": 0,
    "torn": 0,
    "count_matches": true,
    "integrity": "ok"
  },
  "d1": {
    "rows": 101,
    "lost": 0,
    "torn": 0,
    "success": true,
    "count_matches": true
  },
  "ticks_before": {
    "n": 8,
    "last": 1797515737116
  },
  "ticks_after_1500ms": {
    "n": 16,
    "last": 1797515738722
  },
  "alarm_advancing": true
}
PARITY PASS
```

Parity: the unchanged app code got `success: true`, every acked row back intact via `.all()`, and a
matching `.first("n")` count from both Cloudflare's D1 client over the shim (workerd) and miniflare's
D1 (`wrangler dev`). The driver checks those fields; it does not diff full `meta` objects.

Note: `scripts/phase2.sh` also tried `wrangler dev` + `whoami` on the system Node 22.12 and both
failed on wrangler's Node floor (`results/phase2.out`); phase3 re-ran them on Node 22.21.1.

## 3. Same source on real Cloudflare (workers.dev) — PASS, then deleted

Owner's personal Cloudflare account (account id redacted in every saved file), 2026-12-17
14:11–14:13 UTC. Same `src/worker.js`, same `wrangler.jsonc`; the only difference is the D1
placeholder id swapped for a freshly created spike D1 (the `diff` is in the log). No kill test.

Versions: wrangler 4.175.0 on Node v22.21.1 (private `.tools`), driver on Node v22.12.0,
compatibility date `2026-12-01`, D1 region APAC, DO `use_sqlite: true`, Version ID
`670043c1-f88c-49e2-8a47-8828444ad461`.

```bash
# Terminus: token never on argv, never on disk; stdin line 1 = token, line 2 = account id
printf '%s\n%s\n' "$CLOUDFLARE_API_TOKEN" <account-id> |
  ssh fxbuilder-lan 'bash ~/ci/workerd-do-durability/scripts/phase4-cloudflare.sh'
# inside scripts/phase4-cloudflare.sh (CLOUDFLARE_API_TOKEN/ACCOUNT_ID exported from stdin)
wrangler d1 create stellarc-spike-durability
sed "s/0000…0000/<new d1 uuid>/" wrangler.jsonc > wrangler.deploy.jsonc
wrangler deploy -c wrangler.deploy.jsonc
# wait for 20 consecutive {"ok":true} from /health, start `wrangler tail --format json`
node driver/parity.mjs https://stellarc-spike-durability.raisalpwardana.workers.dev 400
wrangler delete stellarc-spike-durability --force
wrangler d1 delete stellarc-spike-durability -y -c wrangler.deploy.jsonc
```

Result (`results/parity-cloudflare.txt`, full log `results/cloudflare-run.txt`):

```
{
  "base": "https://stellarc-spike-durability.raisalpwardana.workers.dev",
  "alarm_start": { "ok": true, "alarm_ms": 200 },
  "acked_do": 300, "acked_d1": 100, "errors": 0, "writes_per_s": 103,
  "do": { "rows": 300, "lost": 0, "torn": 0, "count_matches": true, "integrity": "ok" },
  "d1": { "rows": 100, "lost": 0, "torn": 0, "success": true, "count_matches": true },
  "ticks_before": { "n": 19, "last": 1797516779121 },
  "ticks_after_1500ms": { "n": 28, "last": 1797516780921 },
  "alarm_advancing": true
}
PARITY PASS
parity exit=0
```

(JSON reflowed here; the raw file is the driver's verbatim output.) `PRAGMA quick_check` works in
a Cloudflare SQLite DO (`integrity: "ok"`); alarms at 200 ms advanced 9 ticks in ~1.8 s.
`wrangler tail` during the run saw 98 events, all `ok`/200 (74 `/write`, 23 `/d1/write`, 1
`/health`; `results/cloudflare-tail-summary.txt`) — tail samples under load, so it is not a full
request log.

**Run history — 4 deploys, only the last one passed.** All four were cleaned up.

| Run | Log | Outcome |
|-----|-----|---------|
| 1 | `cloudflare-run-attempt1.txt` | Driver crashed on HTML: brand-new workers.dev route not yet propagated (`/health` answered once, then "There is nothing here yet"). Also `wrangler d1 delete` resolved the name through `./wrangler.jsonc` and tried the placeholder id (`7404 not found`); the spike D1 was deleted by hand via `DELETE /accounts/<id>/d1/database/6e01ed94-…` (success, then `?name=` → `[]`). Fixed: `-c wrangler.deploy.jsonc`. |
| 2 | `cloudflare-run-attempt2.txt` | Same propagation race: one JSON `/health`, then `error code: 1042` / 404 HTML. Fixed: require 20 consecutive JSON `/health` (runs 3 and 4 needed 56 and 72 one-second probes). |
| 3 | `cloudflare-run-attempt3.txt`, `parity-cloudflare-attempt3.txt` | **PARITY FAIL on `errors: 1`**: one `/d1/write` was not acknowledged. 300/300 DO and 99/99 acked D1 rows present, 0 lost, 0 torn, counts match, alarm advancing. The driver does not keep the failed response, so the cause is **unknown** (edge propagation vs. a D1 error on a new database). The un-acked write is not in D1 (rows = acked), so nothing was half-applied. |
| 4 | `cloudflare-run.txt`, `parity-cloudflare.txt` | PASS as above, with `wrangler tail` attached. |

Runs 1–3 used earlier revisions of `phase4-cloudflare.sh` (no/short preflight, no tail); the
committed script is the run-4 version. Treat run 3 as real: 1 failed write in 400 on a
minutes-old worker + D1. A client of D1 over the network must retry un-acked writes either way.

Cleanup proof: after each run the script re-queried the API (end of every log), and an independent
re-check from the Terminus host (`results/cloudflare-cleanup-verify.txt`, 14:13:34 UTC):

```
GET /workers/scripts/stellarc-spike-durability -> 404
GET /workers/scripts ids: ["checkerboard","stopwatch","strata-wiki"]      # pre-existing, untouched
GET /d1/database (all names): ["strata-wiki"]                            # pre-existing, untouched
GET /workers/durable_objects/namespaces (all): []
GET https://stellarc-spike-durability.raisalpwardana.workers.dev/health -> 404
```

`wrangler delete` removed the DO namespace with the script (no `deleted_classes` migration
needed). It also warned `Could not check whether … owns any Cloudflare Container applications:
Unauthorized` (token lacks the Containers scope); none were deployed. After the runs no file under
`~/ci/workerd-do-durability` or `~/.config/.wrangler` on fxbuilder contains the token
(`grep -rlF -f -` with the token on stdin: no matches); `wrangler.deploy.jsonc` was removed.

## Verdict: acceptable for BYOC single-node, with named conditions

**One codebase, two runtimes: validated** on workerd standalone, `wrangler dev` and real
Cloudflare (workers.dev + D1 + SQLite DO), unchanged `src/worker.js` everywhere (one of four
Cloudflare runs had 1 un-acked D1 write, cause unknown; see §3). **workerd `localDisk` DO storage survives process crashes**: 60
random kill -9s under concurrent load lost 0 of 16,327 acknowledged writes, tore nothing, kept
SQLite integrity, and alarms resumed every time; restarts take ~60–90 ms. That is good enough to
back a workflow engine, a queue and a vault **on one node**, provided:

What breaks / what to design around:

1. **`localDisk` is marked `** EXPERIMENTAL; SUBJECT TO BACKWARDS-INCOMPATIBLE CHANGE **`** in
   `workerd.capnp`. Pin the workerd version; treat every upgrade as a storage migration and
   rehearse it against a copy of the data dir.
2. **Single node = single copy.** No replication, no PITR/bookmarks (Cloudflare DO/D1 have them).
   BYOC needs its own backups of `<uniqueKey>/*.sqlite` (+ `-wal`); a consistent copy requires
   stopping workerd or using SQLite's backup API on a WAL-aware snapshot. Unsolved here.
3. **Power loss not tested.** fsync-per-commit was observed, so durability then depends on the
   disk honouring flushes; prove it on the target hardware before calling it done.
4. **Throughput is fsync-bound per DO** (~188 commits/s here). Fine for workflow state and a
   modest queue; a high-rate queue must batch messages per transaction or shard across DOs.
5. **Vault: storage is plaintext SQLite on disk.** A secret vault needs envelope encryption in
   app code (or encrypted disk) on BYOC; Cloudflare's at-rest encryption does not carry over.
6. **D1 on BYOC rests on an internal module.** `cloudflare-internal:d1-api` and its HTTP protocol
   are not a public API. The compat flag `d1_binding_jsrpc` (experimental at 1.20261210) switches
   the client to `fetcher.query()` JSRPC; if it ever becomes default the shim must implement that
   too. The shim also skips `withSession` bookmarks and `db.dump()`.
7. **wrangler needs Node ≥ 22.19**; BYOC needs no Node at all (workerd is one static binary + capnp).

**Cluster mode (not tested, noted only):** this workerd build ships `Config.cluster`
(`--experimental`): instances share state through an S3/GCS/Azure bucket with leases and per-object
leader records, each keeping its own `localDisk`. Its schema states that a `localDisk` already
holding Durable Objects from before cluster mode **is refused at startup and not imported** — so a
single-node BYOC deployment cannot later be flipped to cluster mode in place; it would need an
export/import migration. Plan the data path for that before production data lands on single-node.
