#!/usr/bin/env python3
"""End-to-end test, see common.py. usage: e2e.py [how often to kill each operation half-way]"""
import json, os, random, shutil, signal, subprocess, sys, time
import common
from common import BIN, CONF, LIVE, ROOT, SECRET, SHOP, SRC, check, live_project, record, sh, sql, st

live = live_project()

# ---------------------------------------------------------------- where the copies go
VOL = os.path.realpath(f"{ROOT}/trees"); NEW = f"{LIVE}/100% it's new".ljust(71, "x"); other = lambda *a: sh(["stellarc-workspaces", "--root", NEW, *a], ok=False); shutil.rmtree(f"{VOL}/x", ignore_errors=True); shutil.rmtree(f"{VOL}/y", ignore_errors=True); os.makedirs(f"{VOL}/x/a"); os.makedirs(f"{VOL}/y")
p = st("check", "--volume", f"{VOL}/y", ok=False); check("a second folder is refused", p.returncode and "already in another folder" in p.stdout, p.stdout)
p = other("check", "--volume", "/proc"); check("a folder that is not on btrfs is refused", p.returncode and "not on btrfs" in p.stdout, p.stdout)
p = other("list"); check("no folder yet: says what to do", p.returncode and "--volume DIR" in p.stderr, p.stderr)
other("check", "--volume", f"{VOL}/x/a"); check("the first one is remembered", other("list").returncode == 0)
os.rename(f"{VOL}/x/a", f"{VOL}/x/b"); os.mkdir(f"{VOL}/x/a"); p = other("list")
check("not mounted, with an empty folder on btrfs in its place: stops, and writes nothing there", p.returncode and "Is it mounted?" in p.stderr and not os.listdir(f"{VOL}/x/a"), p.stderr)
p = other("check", "--volume", f"{VOL}/x/a"); check("nor can that empty folder be named, but it says how to start over", p.returncode and "volume.json" in p.stdout and "already in another folder" in p.stdout and not os.listdir(f"{VOL}/x/a"), p.stdout)
other("check", "--volume", f"{VOL}/x/b"); check("the folder moved: naming the new place is enough", other("list").returncode == 0 and os.path.isdir(NEW + "/db/run"))
sql(SRC, 'create database "sales%Q1"'); open(NEW + "/projects/odd.toml", "w").write(SHOP.replace('name = "shop"', 'name = "sales%Q1"'))
p = other("refresh", "odd"); q = other("ensure", "odd", "odd", "--json"); check("a folder with spaces, ' and % works, as long as a socket allows; and a database with %", q.returncode == 0 and sql(json.loads(q.stdout)["env"]["DATABASE_URL"], "select current_database()") == "sales%Q1", p.stderr + q.stderr)
p = other("discard", "odd"); check("and stop again", p.returncode == 0, p.stderr); sql(SRC, 'drop database "sales%Q1"')
sh(f"chmod -R u+rwX {VOL}/x/b/db; for t in {VOL}/x/b/[abt]*/*; do btrfs property set -ts $t ro false; btrfs -q subvolume delete $t; done", ok=False)
shutil.rmtree(f"{VOL}/x"); shutil.rmtree(f"{VOL}/y")

# ---------------------------------------------------------------- the ordinary path
p = st("ensure", "shop", "r0", ok=False); check("not prepared: says what to do", p.returncode and "stellarc-workspaces refresh shop" in p.stderr, p.stderr)
st("refresh", "shop")
t = time.time(); a = st("ensure", "shop", "org/task-1/1"); first = time.time() - t
t = time.time(); again = st("ensure", "shop", "org/task-1/1"); second = time.time() - t
print(f"     first {first:.2f} s, again {second:.2f} s")
check("asking again gives the same workspace", a["id"] == again["id"] and a["created"] and not again["created"])
b = st("ensure", "shop", "org/task-2/1"); A, B = a["path"], b["path"]; da, db = a["env"]["DATABASE_URL"], b["env"]["DATABASE_URL"]
check("repo, dependencies and database are there", open(A + "/a.ts").read() == "one\n" and open(A + "/node_modules/x").read() == "installed\n" and sql(da, "select count(*) from customer") == "20000")
open(A + "/a.ts", "w").write("changed\n"); sql(da, "delete from customer where id > 5")
check("one agent's changes reach neither the other nor the original", open(B + "/a.ts").read() == "one\n" and sql(db, "select count(*) from customer") == "20000" and sql(live, "select count(*) from customer") == "20000")
check("each has a Git branch of its own", sh(f"git -C {A} branch --show-current") == "stellarc/" + a["id"])

# ---------------------------------------------------------------- a copy cannot act on the world
pid = open(f"{ROOT}/db/run/{a['id']}/postmaster.pid").readline().strip()
check("the database has no network", os.readlink(f"/proc/{pid}/ns/net") != os.readlink("/proc/self/ns/net") and sh(f"sudo nsenter -t {pid} -n ip -br addr").split()[:2] == ["lo", "DOWN"])
sql(da, "select pg_switch_wal()"); time.sleep(1); n = len([f for f in os.listdir(LIVE) if f.startswith("ARCHIVED")]); sql(da, "create table z as select generate_series(1,200000)"); sql(da, "select pg_switch_wal()"); time.sleep(1)
check("the copy does not write to the original's archive", sql(da, "show archive_mode") == "off" and n == len([f for f in os.listdir(LIVE) if f.startswith("ARCHIVED")]))

# ---------------------------------------------------------------- trash
sh(f"cd {A} && git config user.name t && git config user.email t@t && git commit -qam unpushed && echo stashed > a.ts && git stash -q && echo x > node_modules/ignored && echo new > untracked")
w = subprocess.Popen(["sleep", "60"], cwd=A); p = st("discard", "org/task-1/1", ok=False); w.kill(); w.wait()
check("not discarded while a process works in it", p.returncode and "still works" in p.stderr, p.stderr)
st("discard", "org/task-1/1"); T = f"{ROOT}/trees/trash/{a['id']}"
check("in the trash it is out of reach and read-only", not os.path.exists(A) and sh(f"touch {T}/y", ok=False).returncode != 0 and not os.path.exists(f"/proc/{pid}"))
a = st("ensure", "shop", "org/task-1/1"); check("asking for it again brings it back", not a["created"])
check("commits, stash, ignored and new files and data come back", sh(f"git -C {A} log --format=%s -1") == "unpushed" and "WIP" in sh(f"git -C {A} stash list")
      and open(A + "/node_modules/ignored").read() == "x\n" and os.path.exists(A + "/untracked") and sql(a["env"]["DATABASE_URL"], "select count(*) from customer") == "5")
check("deleting needs the trash first", st("delete", "org/task-1/1", ok=False).returncode != 0)

# ---------------------------------------------------------------- continuing an earlier attempt
c = st("ensure", "shop", "org/task-1/2", "--from", "org/task-1/1")
check("a new attempt starts from the old one's files and data", os.path.exists(c["path"] + "/untracked") and sql(c["env"]["DATABASE_URL"], "select count(*) from customer") == "5")
open(c["path"] + "/untracked", "w").write("second"); check("and does not change them", open(A + "/untracked").read() == "new\n")

# ---------------------------------------------------------------- time
ws = "ws-" + b["id"]
def later(s, ok=True):
    for f in os.listdir(f"{ROOT}/state"):
        if f.startswith("ws-") and f.endswith(".json"): record(f[:-5], counted=record(f[:-5])["counted"] - s)
    return st("sweep", ok=ok)
later(3601); r = f"{ROOT}/db/run/{b['id']}/postmaster.pid"; check("unused for an hour: its database server stops", not os.path.exists(r))
st("ensure", "shop", "org/task-2/1"); check("and starts again when asked for, with its data", sql(db, "select count(*) from customer") == "20000")
st("keep", a["id"]); later(23 * 3600); check("used a day ago: stays", record(ws)["status"] == "active")
st("renew", b["id"]); later(23 * 3600); check("renewed: the day starts again", record(ws)["status"] == "active")
w = subprocess.Popen(["sleep", "60"], cwd=B); later(5 * 86400); w.kill(); w.wait(); check("somebody works in it: stays", record(ws)["status"] == "active")
later(5 * 86400); check("unused for a day: trash. Marked to keep: stays", record(ws)["status"] == "trash" and record("ws-" + a["id"])["status"] == "active")
later(5 * 365 * 86400); check("a clock that jumps five years does not empty the trash", record(ws)["status"] == "trash")
for _ in range(13): later(86400)
check("after 14 days it is gone", not any(b["id"] in f for d in ("state", "trees/trash", "db/trash", "sock") for f in os.listdir(f"{ROOT}/{d}")))
os.makedirs(f"{ROOT}/trees/agents/somebodys-folder", exist_ok=True); o = st("list", "--json"); st("sweep")
check("an unknown folder is reported and left alone", any("somebodys-folder" in u for u in o["unknown"]) and os.path.exists(f"{ROOT}/trees/agents/somebodys-folder"), o); os.rmdir(f"{ROOT}/trees/agents/somebodys-folder")

# ---------------------------------------------------------------- refresh
sh("cd repo && echo two > a.ts && git commit -qam two"); sql(live, "insert into customer values (0, 'fresh')"); st("refresh", "shop")
d = st("ensure", "shop", "after-refresh")
check("new workspaces start from the refreshed copy, old ones stay", open(d["path"] + "/a.ts").read() == "two\n" and sql(d["env"]["DATABASE_URL"], "select count(*) from customer") == "20001" and sh(f"git -C {A} show HEAD:a.ts") == "changed")
check("outdated prepared copies are gone", len(os.listdir(f"{ROOT}/trees/bases")) == 1 and len(os.listdir(f"{ROOT}/db/seeds")) == 1)
open(CONF, "w").write(SHOP.replace("mkdir -p", "false &&")); p = st("refresh", "shop", ok=False); open(CONF, "w").write(SHOP)
check("a failed refresh keeps the old copy", p.returncode and st("ensure", "shop", "after-failed")["path"] and len(os.listdir(f"{ROOT}/trees/bases")) == 1)

# ---------------------------------------------------------------- mask
open(CONF, "w").write(SHOP + f"""mask = "psql -v ON_ERROR_STOP=1 -c \\"update customer set name = 'masked'\\""\n"""); st("refresh", "shop", "--database"); m = st("ensure", "shop", "masked")
check("masked: the agent sees the masked data, with its rights", sql(m["env"]["DATABASE_URL"], "select count(*), min(name), has_table_privilege('app', 'customer', 'select') from customer") == "20001|masked|t")
sql(m["env"]["DATABASE_URL"], "checkpoint")
def files(i):
    p = sh(f"grep -rlaF -e {SECRET} {ROOT}/db/run/{i} {ROOT}/db/seeds {ROOT}/sock --devices=skip", ok=False)
    if p.returncode > 1: check("the search itself works", False, p.stderr)
    return p.stdout.split()
check("the search does find the secret in an unmasked copy", any(f"db/run/{d['id']}/" in f for f in files(d["id"])))
check("masked: the secret is in none of the raw files", not files(m["id"]), files(m["id"]))
check("masked: no password travels along", sql(m["env"]["DATABASE_URL"], "select count(*) from pg_authid where rolpassword is not null") == "0")
sh("cd repo && echo three > a.ts && git commit -qam three"); open(CONF, "w").write(SHOP + 'mask = "psql -c \'select broken\'"\n'); before = record("project-shop"); p = st("refresh", "shop", ok=False)
check("a failed mask: neither the new database nor the new code is used", p.returncode and "mask" in p.stderr and record("project-shop") == before and len(os.listdir(f"{ROOT}/db/seeds")) == len(os.listdir(f"{ROOT}/trees/bases")) == 1, p.stderr)
p = st("ensure", "shop", "no-mask-yet", ok=False); check("a mask was asked for but is not in the copy: nobody gets that copy", p.returncode and "settings" in p.stderr, p.stderr)
st("refresh", "shop", "--repo"); check("not after refreshing only the code either", st("ensure", "shop", "no-mask-yet", ok=False).returncode)
check("nor through an older workspace", "settings" in st("ensure", "shop", "no-mask-yet", "--from", "after-refresh", ok=False).stderr)
check("who already works goes on", st("ensure", "shop", "after-refresh")["id"] == d["id"]); open(CONF, "w").write(SHOP); st("refresh", "shop")

bad = "psql -v ON_ERROR_STOP=1 -c \"create function fine() returns bool language sql as 'select true'; create table aaa(x int check (fine())); insert into aaa values (1); create or replace function fine() returns bool language sql as 'select false'\""
open(CONF, "w").write(SHOP + f"mask = {json.dumps(bad)}\n")
p = st("refresh", "shop", "--database", ok=False, timeout=60); check("masked data that cannot be moved is an error, not an endless wait", p.returncode and "moving the masked data" in p.stderr, p.stderr); open(CONF, "w").write(SHOP)

# ---------------------------------------------------------------- things that go wrong
seed = f"{ROOT}/db/seeds/{record('project-shop')['database']['id']}"; ready = st("check", "--project", "shop", ok=False).returncode; os.rename(seed, seed + "x"); p = st("check", "--project", "shop", ok=False)
check("the check notices a prepared database that is gone", ready == 0 and p.returncode and "is gone" in p.stdout, p.stdout); os.rename(seed + "x", seed)
x, y = st("ensure", "shop", "x"), st("ensure", "shop", "y"); st("discard", "x"); block = f"{ROOT}/db/trash/{y['id']}"; os.makedirs(block + "/in-the-way")
p = later(86400, ok=False); one = record("ws-" + x["id"])["idle"]; q = st("sweep", ok=False); two = record("ws-" + x["id"])["idle"]
check("a clean-up that keeps failing is reported, and counts no day twice", p.returncode and q.returncode and y["id"] in p.stderr and 86400 <= one <= two < 86460, (p.stderr, one, two))
shutil.rmtree(block); st("sweep"); check("and is finished once it can be", os.path.exists(block) and not os.path.exists(y["path"]))
y = st("ensure", "shop", "y"); record("ws-" + y["id"], status="creating"); sh(f"sudo chattr +i {y['path']}")
bad = [st("ensure", "shop", "y", ok=False), st("restore", "y", ok=False), st("keep", y["id"], ok=False)]
check("a workspace on its way out is never handed out or rescued", all(p.returncode for p in bad) and record("ws-" + y["id"])["status"] == "creating", bad)
sh(f"sudo chattr -i {y['path']}"); z = st("ensure", "shop", "y"); check("once it is gone, a new one is made", z["created"] and z["id"] != y["id"] and open(z["path"] + "/a.ts").read() == "three\n")
fake = f"{ROOT}/state/ws-0123456789abcdef.json"; shutil.copy(f"{ROOT}/state/ws-{z['id']}.json", fake); json.dump({**json.load(open(fake)), "status": "deleting"}, open(fake, "w"))
p = st("list", ok=False); check("a record that is about another workspace stops everything and deletes nothing", p.returncode and "0123456789abcdef" in p.stderr and os.path.exists(z["path"] + "/a.ts"), p.stderr); os.remove(fake)
u = z["env"]["DATABASE_URL"]; sql(u, "create table kept as select 1 as n"); f = f"{ROOT}/db/run/{z['id']}/postmaster.pid"; pid = open(f).readline().strip(); text = open(f).read()
sh(f"kill -9 {pid}"); time.sleep(1); open(f, "w").write(text.replace(pid, str(os.getpid()), 1)); st("ensure", "shop", "y"); check("a process number that now belongs to somebody else is no database server", sql(u, "select n from kept") == "1")
st("discard", "y"); st("ensure", "shop", "y", env={**os.environ, "STELLARC_NODE_TOKEN": "leak", "PGPORT": "1", "PGHOST": "/nowhere"})
seen = sql(u, "create temp table e(l text); copy e from program 'env'; select string_agg(l, ' ') from e"); check("the database server knows none of the caller's secrets", "PATH=" in seen and "leak" not in seen, seen)
hidden = subprocess.Popen([sys.executable, "-c", "import ctypes, time; c = ctypes.CDLL(None); c.prctl(15, b'postgres'); c.prctl(4, 0); print(1, flush=True); time.sleep(99)"], stdout=subprocess.PIPE, cwd=f"{ROOT}/db/run/{z['id']}"); hidden.stdout.readline()
p = st("discard", "y", ok=False); check("a database server that cannot be looked at does not count as stopped", p.returncode and "cannot see" in p.stderr and os.path.exists(f"{ROOT}/db/run/{z['id']}"), p.stderr); hidden.kill(); hidden.wait(); st("ensure", "shop", "y")

# ---------------------------------------------------------------- one attempt at a time
stubborn = subprocess.Popen(["sh", "-c", 'trap "" TERM; while :; do sleep 0.2; done'], cwd="/", env={**os.environ, "STELLARC_WORKSPACE": z["id"]}); person = subprocess.Popen(["sleep", "99"], cwd=z["path"])
st("ensure", "shop", "y"); check("asking again leaves a working agent alone", stubborn.poll() is None)
check("nobody copies a workspace while somebody works in it", "still works" in st("ensure", "shop", "copy-of-y", "--from", "y", ok=False).stderr)
st("ensure", "shop", "y", "--attempt", "2"); stubborn.wait(5); check("a new attempt ends the old one, but not a person who looks around", person.poll() is None); person.kill(); person.wait()
second = subprocess.Popen(["sleep", "99"], cwd="/", env={**os.environ, "STELLARC_WORKSPACE": z["id"]}); st("ensure", "shop", "y", "--attempt", "2"); check("the same attempt can ask again without ending itself", second.poll() is None)
p = st("ensure", "shop", "y", "--attempt", "1", ok=False)
check("an old attempt that comes late is refused, and ends nothing", p.returncode and "too late" in p.stderr and second.poll() is None, p.stderr); second.kill(); second.wait()

# ---------------------------------------------------------------- names from outside
check("a run name is never a path", os.path.dirname(st("ensure", "shop", "../../../etc/x; rm -rf /")["path"]) == os.path.realpath(f"{ROOT}/trees/agents"))
check("strange project names are refused", all(st("ensure", n, "r", ok=False).returncode for n in ("../shop", "", "a/b", "Shop")))

# ---------------------------------------------------------------- killed half-way
need = int(sys.argv[1]) if len(sys.argv) > 1 else 5; random.seed(1); hits = {}; takes = {}; i = 0
OPS = {"new": ["ensure", "shop", "{}-new"], "copy": ["ensure", "shop", "{}-new", "--from", "{}"], "discard": ["discard", "{}"], "restore": ["restore", "{}"], "refresh": ["refresh", "shop"]}
while min(hits.get(o, 0) for o in OPS) < need:
    i += 1; op = min(OPS, key=lambda o: hits.get(o, 0)); run = f"kill-{i}"
    if i > need * 40: check("enough interruptions", False, hits)
    e = st("ensure", "shop", run); open(e["path"] + "/work", "w").write(str(i)); sh(f"sync -f {e['path']}"); sql(e["env"]["DATABASE_URL"], f"create table mark as select {i} as n")
    if op == "restore": st("discard", run)
    t = time.time(); q = subprocess.Popen(["stellarc-workspaces", "--root", ROOT, *(a.format(run) for a in OPS[op])], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    try: q.wait(random.uniform(0, takes.get(op, 0.3))); takes[op] = time.time() - t
    except subprocess.TimeoutExpired:
        hits[op] = hits.get(op, 0) + 1
        os.kill(q.pid, signal.SIGKILL) if i % 2 else os.killpg(q.pid, signal.SIGKILL)  # it alone, or with all it started
        q.wait()
    o = st("list", "--json"); w = {x["run"]: x for x in o["workspaces"]}
    if o["unknown"] or o["problems"] or run not in w or any(x["status"] not in ("active", "trash") for x in w.values()): check(f"round {i} {op}", False, o)
    for r in [run] + [run + "-new"] * (op == "copy" and run + "-new" in w):
        e = st("ensure", "shop", r)
        if open(e["path"] + "/work").read() != str(i) or sql(e["env"]["DATABASE_URL"], "select n from mark") != str(i): check(f"round {i} {op}: work lost in {r}", False)
    for x in (run, run + "-new"): st("discard", x, ok=False); st("delete", x, ok=False)
st("refresh", "shop"); o = st("list", "--json")
check(f"killed half-way {hits}: nothing lost, nothing left over", not o["unknown"] and not o["problems"] and len(os.listdir(f"{ROOT}/trees/bases")) == 1 and len(os.listdir(f"{ROOT}/db/seeds")) == 1, o)
for w in o["workspaces"]: st("discard", w["id"]); st("delete", w["id"])
left = {d: os.listdir(f"{ROOT}/{d}") for d in ("trees/agents", "trees/trash", "db/run", "db/trash")}
check("everything deleted: empty", not any(left.values()), left)
os.remove(CONF); st("sweep")
check("a removed project: its prepared copies go", not os.listdir(f"{ROOT}/trees/bases") and not os.listdir(f"{ROOT}/db/seeds")); open(CONF, "w").write(SHOP); st("refresh", "shop")
sh(f"{BIN}pg_ctl -D pg -m fast stop"); print(f"{common.checks} checks passed")
