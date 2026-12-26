#!/usr/bin/env python3
"""The slow checks: size, refreshes under load, a damaged index, a full disk. See common.py.
usage: stress.py [refreshes under load]"""
import os, shutil, subprocess, sys, time
from common import BIN, LIVE, ROOT, SRC, check, live_project, sh, sql, st

N = int(sys.argv[1]) if len(sys.argv) > 1 else 100
live_project(); os.remove(f"{ROOT}/projects/shop.toml")
url = lambda name: f"postgresql://postgres@/{name}?host={LIVE}/s"
def project(name, repo): open(f"{ROOT}/projects/{name}.toml", "w").write(f'repo = "{repo}"\n[database]\nversion = 18\nsource = "{SRC}"\nname = "{name}"\n')
def bench(name, *a): return [BIN + "pgbench", "-h", LIVE + "/s", "-U", "postgres", *a, name]
SUMS = "select (select sum(abalance) from pgbench_accounts) = (select sum(delta) from pgbench_history), (select sum(tbalance) from pgbench_tellers) = (select sum(bbalance) from pgbench_branches), (select count(*) from pgbench_history)"

# refreshes while the live database is written to
sql(SRC, "create database load"); sh(bench("load", "-i", "-q", "-s", "5")); project("load", LIVE + "/repo"); st("refresh", "load", "--repo")
w = subprocess.Popen(bench("load", "-c", "4", "-T", "100000"), stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL); time.sleep(2); t = time.time(); rows = 0
for i in range(N):
    st("refresh", "load", "--database"); e = st("ensure", "load", "load"); a, b, n = sql(e["env"]["DATABASE_URL"], SUMS).split("|")
    if (a, b) != ("t", "t") or int(n) <= rows or w.poll() is not None: check(f"refresh {i}: the books balance, and hold more than last time", False, (a, b, n, rows, w.poll()))
    rows = int(n); st("discard", "load"); st("delete", "load")
w.terminate(); w.wait(); check(f"{N} refreshes under load: every copy complete, newer than the last, and its books balance ({(time.time() - t) / N:.1f} s each, {rows} payments)", rows > 0)

# an index that misses a row
before = open(f"{ROOT}/state/project-load.json").read()
sql(url("load"), "update pg_index set indisready = false, indisvalid = false where indexrelid = 'pgbench_tellers_pkey'::regclass")
sql(url("load"), "insert into pgbench_tellers values (999999, 1, 0, '')"); sql(url("load"), "update pg_index set indisready = true, indisvalid = true where indexrelid = 'pgbench_tellers_pkey'::regclass")
p = st("refresh", "load", "--database", ok=False)
check("a damaged index in the original: refused, the old copy stays", p.returncode and "damaged" in p.stderr and before == open(f"{ROOT}/state/project-load.json").read(), p.stderr); sql(SRC, "drop database load"); os.remove(f"{ROOT}/projects/load.toml"); st("sweep")

# size
big = LIVE + "/big"; os.makedirs(big)
for d in range(600):
    os.makedirs(f"{big}/{d}")
    for f in range(100): open(f"{big}/{d}/{f}.ts", "w").write(f"export const x = {d * f}\n" * 20)
sh(f"cd {big} && git init -q -b main && git add -A && git -c user.name=t -c user.email=t@t commit -qm big")
sql(SRC, "create database big"); sh(bench("big", "-i", "-q", "-s", "68")); size = sql(SRC, "select pg_size_pretty(pg_database_size('big'))"); project("big", big)
t = time.time(); st("refresh", "big"); r = time.time() - t; made = []
for i in range(5): t = time.time(); e = st("ensure", "big", f"big-{i}"); made.append((time.time() - t, e))
whole = [sh(f"find {e['path']} -name '*.ts' | wc -l") == "60000" and sql(e["env"]["DATABASE_URL"], "select count(*) from pgbench_accounts") == "6800000" for _, e in made]
check(f"60,000 files and {size}: ready in {', '.join(f'{x:.2f}' for x, _ in made)} s (refresh took {r:.0f} s)", max(x for x, _ in made) < 3 and all(whole), whole)

# a full disk, while the live database is on another one
check("the live database is on another disk than the copies", len({os.stat(x).st_dev for x in (LIVE, f"{ROOT}/db", f"{ROOT}/trees")}) == 3)
fill = f"{ROOT}/state/FILL"; free = lambda: shutil.disk_usage(ROOT).free
sh(["fallocate", "-l", str(free() - int(shutil.disk_usage(ROOT).total * 0.1)), fill]); p = st("ensure", "big", "one-more", ok=False)
check("a nearly full disk: no new workspace, and it says why", p.returncode and "free" in p.stderr and "trash" in p.stderr, p.stderr); print("    ", p.stderr.strip())
check("existing workspaces still open", st("ensure", "big", "big-0")["created"] is False)
sh(["dd", "if=/dev/zero", f"of={fill}2", "bs=1M"], ok=False); left = free(); check(f"now the disk really is full ({left} bytes left)", left < 1 << 20)
new = e["path"] + "/written-when-full"; open(new, "wb").write(os.urandom(50 << 20)); sh(f"sync -f {e['path']}")
check("files in workspaces can still be written, the live database still commits", os.path.getsize(new) == 50 << 20 and sql(SRC, "create table still(x int)") == "CREATE TABLE")
for f in (fill, fill + "2"): os.remove(f)
o = st("list", "--json"); check("space back: all in order", not o["problems"] and not o["unknown"], o)
for w in o["workspaces"]: st("discard", w["id"]); st("delete", w["id"])
sh(f"{BIN}pg_ctl -D {LIVE}/pg -m fast stop"); print("stress passed")
