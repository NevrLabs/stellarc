# stellarc-workspaces

Gives every agent its own copy of a repo, dependencies installed, and its own copy of the database. Copies share all
unchanged data, and making one took under half a second in our tests. The Stellarc daemon calls it for each task and
reads its JSON; you can also use it by hand. One program, no service of its own, never root.

## Set it up

You need Linux with `git`, `btrfs-progs`, a **btrfs folder that belongs to you**, and for databases the same major version
of Postgres as the live one. It does not matter who made the folder. By hand, on a spare partition:

```bash
sudo mkfs.btrfs /dev/sdX1                       # wipes it
sudo mkdir -p /srv/agents                       # add it to /etc/fstab too
sudo mount -o noatime,nosuid,nodev,user_subvol_rm_allowed /dev/sdX1 /srv/agents
sudo chown $USER: /srv/agents

cargo build --locked --release
sudo install -m 755 target/release/stellarc-workspaces /usr/local/bin/
stellarc-workspaces check --volume /srv/agents  # says what is missing, and remembers the folder
```

Its own files are in `~/.local/share/stellarc-node/workspaces`. If that is on XFS, database copies stay there, which is
faster. Else they go into the btrfs folder.

The btrfs folder gets a small marker file, `.stellarc-workspaces.json`. Without it, for example when the disk is not
mounted, everything stops and nothing is written. So mount the disk before you name the folder for the first time. If
the folder moves, name it again with `check --volume`.

### Network

A copied database runs without network. Ubuntu lets only chosen programs do that:

```bash
sudo cp apparmor /etc/apparmor.d/stellarc-workspaces && sudo apparmor_parser -r /etc/apparmor.d/stellarc-workspaces
```

Every user of the machine can then cut programs off from the network through it.

## Describe a project

```toml
# ~/.local/share/stellarc-node/workspaces/projects/shop.toml
repo = "git@github.com:acme/shop.git"
ref = "main"                          # default
setup = "bun install"                 # optional, run once per refresh, not per copy

[database]                            # optional
version = 18                          # the same major version as the live one
source = "host=db.example user=replicator dbname=postgres"   # password: ~/.pgpass
name = "shop"
mask = "psql -v ON_ERROR_STOP=1 -f /etc/shop/mask.sql"       # optional, before any agent sees the data
```

The live database is only read. `source` needs a role with `REPLICATION`.

```bash
stellarc-workspaces refresh shop           # prepare it: slow, and again whenever copies should be newer
stellarc-workspaces ensure shop my-task    # {"path": "...", "env": {"DATABASE_URL": "..."}, ...}
stellarc-workspaces discard my-task        # to the trash, for 14 days
```

`ensure` again with the same name gives the same workspace, from the trash too. `--help` lists the rest.

## Good to know

- **There is no wall between agents yet.** They run as one user and can reach each other's copies and whatever that
  user can. Use it for agents you trust as much as yourself.
- **A copied database's settings are replaced:** it cannot replicate, archive or call out by itself. It is not locked in:
  it runs as your user and sees your files. An app that you connect to it can still send a real email.
- **A mask is as good as you write it.** Its result goes into new files, so nothing of the original stays behind, but
  nobody checks whether you forgot a column. Change the settings and new workspaces wait for the next `refresh`.
  Change only the script behind them, and you must run `refresh` yourself.
- **It does not bring changes back.** Code goes back with `git push` as always. Database changes go back as a migration
  in that code.
- **It counts as unused** when nothing that the agent started is still running, and nobody has a shell in there. A dev
  server that an agent leaves behind keeps its copy, until a new attempt (`ensure --attempt N`) ends it. Unused for an
  hour: its database server stops. For a day: it goes to the trash. `sweep` does both; the daemon runs it every hour.
- **Below 20% free space** there are no new workspaces.
- **Done with a project?** Delete its `.toml`; the next sweep removes its prepared copies.
- **Do your own backups.** The trash protects from mistakes, not from a broken disk.

## Tests

`cargo test`, and on a throwaway machine with real btrfs, XFS and Postgres `tests/e2e.py`, `stress.py` and `reset.py`.
[CI](../../../.github/workflows/workspaces.yml) shows how to set such a machine up.
