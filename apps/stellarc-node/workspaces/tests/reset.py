#!/usr/bin/env python3
"""Resets a throwaway machine without warning in the middle of an operation, again and again, and looks at what is left.
A reset is not a power cut: the disk keeps its power. Run it from another computer, after e2e.py ran on the machine:
usage: reset.py HITS FOLDER-WITH-THESE-TESTS-ON-THE-MACHINE ssh [options] user@machine"""
import json, os, random, subprocess, sys, time

OPS = [["refresh", "shop"], ["discard", "work"], ["ensure", "shop", "new-{}"], ["ensure", "shop", "copy-{}", "--from", "work"], ["restore", "work"]]


def step(n, last):
    """On the machine: check what the last reset left, then start the next operation and pull the plug."""
    from common import BIN, LIVE, check, sh, sql, st
    h = os.path.expanduser("~/reset"); sh(f"[ -S {LIVE}/s/.s.PGSQL.5432 ] && {BIN}pg_isready -q -h {LIVE}/s || {{ rm -f {LIVE}/pg/postmaster.pid {LIVE}/s/.s*; {BIN}pg_ctl -D {LIVE}/pg -w -l {LIVE}/log start; }}")
    look = lambda run: (lambda e: (open(e["path"] + "/work").read(), sql(e["env"]["DATABASE_URL"], "select max(n) from mark")))(st("ensure", "shop", run))
    if n > 1:
        op = json.load(open(h + ".op")); o = st("list", "--json"); rc = open(h + ".done").read().strip() if os.path.exists(h + ".done") else None; hit = rc is None and os.path.exists(h + ".started"); runs = [w["run"] for w in o["workspaces"]]
        good = rc in (None, "0") and not o["unknown"] and not o["problems"] and all(w["status"] in ("active", "trash") for w in o["workspaces"]) and all(look(r) == (str(n - 1),) * 2 for r in ["work"] + [r for r in runs if r == f"copy-{n - 1}"])
        check(f"reset {n - 1} {'during' if hit else 'before' if rc is None else 'after'}: {' '.join(op)}", good, (rc, o, look("work")))
        for r in runs:
            if r != "work": st("discard", r, ok=False); st("delete", r)
    if last: return
    e = st("ensure", "shop", "work"); open(e["path"] + "/work", "w").write(str(n)); sql(e["env"]["DATABASE_URL"], "create table if not exists mark(n int)"); sql(e["env"]["DATABASE_URL"], f"insert into mark values ({n})")
    op = [a.format(n) for a in OPS[n % len(OPS)]]
    if op[0] == "restore": st("discard", "work")
    json.dump(op, open(h + ".op", "w")); sh(f"rm -f {h}.done {h}.started; sync"); sh("echo 1 | sudo tee /proc/sys/kernel/sysrq")
    subprocess.Popen(["sh", "-c", f"sleep 1; touch {h}.started; sync {h}.started; stellarc-workspaces {' '.join(op)}; echo $? > {h}.done; sync {h}.done"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)
    wait = random.uniform(0, 3 if op[0] == "refresh" else 0.25)
    subprocess.Popen(["sudo", "sh", "-c", f"sleep {1 + wait}; echo b > /proc/sysrq-trigger"], stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def drive(want, folder, ssh):
    def on(cmd, t=90):
        try: return subprocess.run([*ssh, cmd], capture_output=True, text=True, timeout=t)
        except subprocess.TimeoutExpired: return None
    def up(old):
        for _ in range(60):
            p = on("cat /proc/sys/kernel/random/boot_id; test -e /etc/stellarc-disposable || exit 9; stellarc-workspaces list >/dev/null && echo up", 15)
            if p and p.returncode == 9: sys.exit("refused: not a throwaway machine")
            if p and p.returncode == 0 and p.stdout.split()[0] != old: return p.stdout.split()[0]
            time.sleep(2)
        sys.exit("the machine did not come back")
    boot, hits, n = up(""), 0, 0
    while hits < want:
        n += 1
        if n > want * 4: sys.exit(f"only {hits} resets hit an operation")
        p = on(f"cd {folder} && python3 reset.py step {n}"); out = (p.stdout + p.stderr).strip() if p else ""
        if out: print(out, flush=True)
        if "FAIL" in out or "Traceback" in out: sys.exit(1)
        hits += " during: " in out; boot = up(boot)
    p = on(f"cd {folder} && python3 reset.py step {n + 1} last"); print(p.stdout.strip() if p else "no answer")
    if not p or p.returncode: sys.exit(p.stderr if p else 1)
    print(f"{hits} resets in the middle of an operation, {n} in all: nothing lost")


if sys.argv[1] == "step": step(int(sys.argv[2]), len(sys.argv) > 3)
else: drive(int(sys.argv[1]), sys.argv[2], sys.argv[3:])
