use std::path::PathBuf;
use std::process::ExitCode;
use stellarc_workspaces::check::{self, Level};
use stellarc_workspaces::{Error, Result, Status, Workspaces};

const HELP: &str = "stellarc-workspaces: every agent its own copy of a repo and its database

  check [--volume DIR] [--project PROJECT]...   is this machine fit for it? DIR: the btrfs folder for the copies, once
  refresh PROJECT [--repo | --database]         prepare fresh copies for new workspaces
  ensure PROJECT RUN [--from RUN] [--attempt N] the workspace of this run, made or restored if needed; prints JSON.
                                                --attempt ends what earlier attempts left running, and refuses
                                                them from now on
  renew RUN                                     still in use (unused for a day: to the trash)
  keep RUN [--off]                              never move it to the trash by itself
  discard RUN                                   to the trash, for 14 days
  restore RUN                                   back from the trash
  delete RUN                                    delete from the trash now, for good
  sweep                                         clean up what is due; the Stellarc daemon does it every hour
  list                                          everything on this machine

RUN is any name you choose, or the workspace's ID. Options for all: --json, --root DIR (or STELLARC_WORKSPACES_ROOT,
default ~/.local/share/stellarc-node/workspaces). Projects are described in ROOT/projects/PROJECT.toml, see the README.";

struct Args {
    words: Vec<String>,
    flags: Vec<String>,
    values: Vec<(String, String)>,
}
impl Args {
    fn parse() -> Result<Self> {
        let mut a = Args {
            words: vec![],
            flags: vec![],
            values: vec![],
        };
        let mut it = std::env::args().skip(1);
        while let Some(x) = it.next() {
            match x.as_str() {
                "--json" | "--off" | "--repo" | "--database" | "--help" => a.flags.push(x),
                "--volume" | "--from" | "--attempt" | "--project" | "--root" => {
                    let v = it
                        .next()
                        .ok_or_else(|| Error(format!("{x} needs a value")))?;
                    a.values.push((x, v));
                }
                "--" => a.words.extend(it.by_ref()),
                _ if x.starts_with('-') => return Err(Error(format!("unknown option {x}"))),
                _ => a.words.push(x),
            }
        }
        Ok(a)
    }
    fn flag(&self, f: &str) -> bool {
        self.flags.iter().any(|x| x == f)
    }
    fn value(&self, f: &str) -> Option<&str> {
        self.values
            .iter()
            .rev()
            .find(|(k, _)| k == f)
            .map(|(_, v)| v.as_str())
    }
}

fn main() -> ExitCode {
    match go() {
        Ok(good) => ExitCode::from(u8::from(!good)),
        Err(e) => {
            eprintln!("stellarc-workspaces: {e}");
            ExitCode::FAILURE
        }
    }
}

fn json(v: &impl serde::Serialize) -> Result<bool> {
    println!("{}", serde_json::to_string_pretty(v)?);
    Ok(true)
}

fn go() -> Result<bool> {
    let a = Args::parse()?;
    let words: Vec<&str> = a.words.iter().map(String::as_str).collect();
    if a.flag("--help") || words.is_empty() {
        println!("{HELP}");
        return Ok(true);
    }
    let root = a
        .value("--root")
        .map(PathBuf::from)
        .or_else(|| std::env::var_os("STELLARC_WORKSPACES_ROOT").map(PathBuf::from))
        .or_else(|| {
            let home = std::env::var_os("HOME").filter(|h| !h.is_empty())?;
            Some(PathBuf::from(home).join(".local/share/stellarc-node/workspaces"))
        })
        .ok_or_else(|| Error("no HOME, so say where: --root DIR".into()))?;
    let open = || Workspaces::open(&root, None);
    match words[..] {
        ["check"] => run_check(&a, &root),
        ["refresh", p] => open()?
            .refresh(p, !a.flag("--database"), !a.flag("--repo"))
            .map(|()| true),
        ["ensure", p, run] => {
            let attempt = a
                .value("--attempt")
                .map(|n| {
                    n.parse()
                        .map_err(|_| Error("--attempt is a whole number".into()))
                })
                .transpose()?;
            json(&open()?.ensure(p, run, a.value("--from"), attempt)?)
        }
        ["renew", run] => json(&open()?.renew(run)?),
        ["keep", run] => json(&open()?.keep(run, !a.flag("--off"))?),
        ["discard", run] => json(&open()?.discard(run)?),
        ["restore", run] => json(&open()?.restore(run)?),
        ["delete", run] => json(&open()?.delete(run)?),
        ["sweep"] => json(&open()?.sweep()?),
        ["list"] => list(&a, &open()?),
        _ => Err(Error(format!("I do not understand that.\n\n{HELP}"))),
    }
}

fn run_check(a: &Args, root: &std::path::Path) -> Result<bool> {
    let projects: Vec<String> = a
        .values
        .iter()
        .filter(|(k, _)| k == "--project")
        .map(|(_, v)| v.clone())
        .collect();
    let checks = check::check(
        root,
        a.value("--volume").map(std::path::Path::new),
        &projects,
    );
    let good = checks.iter().all(|c| c.level != Level::Fail);
    if a.flag("--json") {
        json(&serde_json::json!({ "ok": good, "checks": checks }))?;
        return Ok(good);
    }
    for c in &checks {
        let mark = match c.level {
            Level::Ok => "ok",
            Level::Warn => "warn",
            Level::Fail => "FAIL",
        };
        println!("{mark:<8} {:<17} {}", c.name, c.found);
        if let Some(x) = &c.advice {
            println!("{:<26} -> {x}", "");
        }
    }
    println!(
        "{}",
        if good {
            "\nReady."
        } else {
            "\nNot ready yet: see FAIL above."
        }
    );
    Ok(good)
}

fn list(a: &Args, s: &Workspaces) -> Result<bool> {
    let o = s.list()?;
    if a.flag("--json") {
        return json(&o);
    }
    for w in &o.workspaces {
        let state = match w.status {
            Status::Trash => format!("trash, {} days left", 14u64.saturating_sub(w.idle / 86400)),
            _ if w.keep => "kept".into(),
            _ => format!("unused for {} h", w.idle / 3600),
        };
        println!("{}  {:<16} {:<22} {}", w.id, w.project, state, w.run);
    }
    for u in &o.unknown {
        println!("unknown folder, left alone: {}", u.display());
    }
    for p in &o.problems {
        println!("problem, tried again at the next call: {p}");
    }
    for (d, f) in &o.free_percent {
        println!("{f}% free in {}", d.display());
    }
    Ok(true)
}
