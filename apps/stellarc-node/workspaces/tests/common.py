"""Shared by the tests. Run them as an ordinary user with sudo, only on a throwaway machine where `stellarc-workspaces check` says "Ready"."""
import json, os, shutil, subprocess, sys

ROOT = os.environ.get("STELLARC_WORKSPACES_ROOT", os.path.expanduser("~/.local/share/stellarc-node/workspaces"))
if not os.path.exists("/etc/stellarc-disposable"): sys.exit("refused: not a throwaway machine")
BIN = "/usr/lib/postgresql/18/bin/"
SECRET = "Zaphod-Only-In-Production"
LIVE = os.path.expanduser("~/live")
SRC = f"host={LIVE}/s port=5432 user=postgres dbname=postgres"
CONF = f"{ROOT}/projects/shop.toml"
SHOP = f"""repo = "{LIVE}/repo"
setup = "mkdir -p node_modules && echo installed > node_modules/x"
[database]
version = 18
source = "{SRC}"
name = "shop"
"""
checks = 0


def sh(cmd, ok=True, **k):
    p = subprocess.run(cmd, shell=isinstance(cmd, str), capture_output=True, text=True, **k)
    if ok and p.returncode: raise SystemExit(f"FAILED {cmd}\n{p.stdout[-800:]}\n{p.stderr[-1500:]}")
    return p.stdout.strip() if ok else p


def st(*a, ok=True, **k):
    p = sh(["stellarc-workspaces", "--root", ROOT, *a], ok=False, **k)
    if ok and p.returncode: raise SystemExit(f"FAILED stellarc-workspaces {a}: {p.stderr}")
    if not ok: return p
    return json.loads(p.stdout) if p.stdout.startswith(("{", "[")) else p.stdout


def check(what, good, detail=""):
    global checks
    checks += 1
    print("ok  " if good else "FAIL", what, "" if good else detail, flush=True)
    if not good: sys.exit(1)


def sql(url, q, ok=True):
    p = sh([BIN + "psql", "-XAt", "-d", url, "-c", q], ok=False)
    if ok and p.returncode: raise SystemExit(f"FAILED {q}: {p.stderr}")
    return p.stdout.strip() if ok else p


def record(name, **k):
    p = f"{ROOT}/state/{name}.json"; d = json.load(open(p))
    if k: d.update(k); json.dump(d, open(p, "w"))
    return d


def live_project():
    """No workspaces, and a live database and repo of its own. Returns the address of the live database."""
    sh(f"{BIN}pg_ctl -D {LIVE}/pg -m immediate stop", ok=False)
    sh(f"for p in /proc/[0-9]*; do case $(readlink $p/cwd) in {ROOT}/*) kill -9 ${{p#/proc/}};; esac; done; sleep 0.5", ok=False)
    sh(f"sudo chattr -Rf -i {ROOT}/trees/agents; for t in {ROOT}/trees/*/*; do btrfs property set -ts $t ro false; btrfs -q subvolume delete $t; done", ok=False)
    sh(f"chmod -R u+rwX {ROOT}/db/; rm -rf {ROOT}/db/*/* {ROOT}/sock/* {ROOT}/projects/* {ROOT}/state/*", ok=False)
    shutil.rmtree(LIVE, ignore_errors=True); os.makedirs(LIVE + "/s"); os.chdir(LIVE)
    sh(f"{BIN}initdb -D pg -U postgres -A trust")
    open("pg/postgresql.conf", "a").write(f"listen_addresses=''\nunix_socket_directories='{LIVE}/s'\narchive_mode=on\narchive_command='touch {LIVE}/ARCHIVED-BY-%f'\n")
    sh(f"{BIN}pg_ctl -D pg -w -l log start"); live = f"postgresql://postgres@/shop?host={LIVE}/s"
    sql(SRC, "create database shop"); sql(SRC, "create role app login password 'live-password'"); sql(SRC, "create role stellarc")
    sql(live, f"create table customer(id int primary key, name text); insert into customer select g, '{SECRET}-' || g from generate_series(1, 20000) g; grant select on customer to app")
    sh("git init -q -b main repo && cd repo && git config user.name t && git config user.email t@t && echo one > a.ts && echo node_modules > .gitignore && git add -A && git commit -qm one")
    open(CONF, "w").write(SHOP)
    return live
