//! Is this machine fit for workspaces? It says what is missing and changes nothing outside its own folder.

use crate::{Result, Workspaces, free, pg, run};
use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Serialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Level {
    Ok,
    Warn,
    Fail,
}

#[derive(Serialize)]
pub struct Check {
    pub name: &'static str,
    pub level: Level,
    pub found: String,
    /// What to do about it.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub advice: Option<String>,
}

fn ok(name: &'static str, found: impl Into<String>) -> Check {
    Check {
        name,
        level: Level::Ok,
        found: found.into(),
        advice: None,
    }
}
fn bad(name: &'static str, level: Level, found: impl Into<String>, advice: &str) -> Check {
    Check {
        name,
        level,
        found: found.into(),
        advice: Some(advice.into()),
    }
}

/// `projects` must be ready for new workspaces.
pub fn check(root: &Path, volume: Option<&Path>, projects: &[String]) -> Vec<Check> {
    let missing: Vec<&str> = ["git", "btrfs"]
        .into_iter()
        .filter(|t| run(Command::new(t).arg("--version")).is_err())
        .collect();
    let mut v = vec![if missing.is_empty() {
        ok("tools", "git, btrfs")
    } else {
        let found = format!("missing: {}", missing.join(", "));
        bad(
            "tools",
            Level::Fail,
            found,
            "sudo apt install git btrfs-progs",
        )
    }];
    let w = Workspaces::open(root, volume);
    // Only databases need it. A project that cannot be read fails below.
    let databases = w.as_ref().is_ok_and(|w| {
        projects
            .iter()
            .any(|n| w.project(n).is_ok_and(|p| p.database.is_some()))
    });
    v.push(if pg::can_isolate() {
        ok("isolation", "database copies can run without network")
    } else {
        bad(
            "isolation",
            if databases { Level::Fail } else { Level::Warn },
            "database copies cannot be cut off from the network, so they will not start",
            "allow it for this program, see \"Network\" in apps/stellarc-node/workspaces/README.md",
        )
    });
    let w = match w {
        Ok(w) => w,
        Err(e) => {
            v.push(bad(
                "storage",
                Level::Fail,
                e.0,
                "make or mount a btrfs volume that belongs to this user",
            ));
            return v;
        }
    };
    v.push(ok(
        "storage",
        format!("copies are in {}", w.trees.display()),
    ));
    let options = run(Command::new("findmnt")
        .args(["-no", "OPTIONS", "-T"])
        .arg(&w.trees))
    .unwrap_or_default();
    if !options.contains("user_subvol_rm_allowed") {
        v.push(bad(
            "fast delete",
            Level::Warn,
            "copies are deleted file by file",
            "add the mount option user_subvol_rm_allowed",
        ));
    }
    v.push(match space(&w) {
        Ok(n) if n >= 20 => ok("space", format!("{n}% free")),
        // Only a warning: the daemon must still start, because its sweep is what frees space.
        Ok(n) => bad(
            "space",
            Level::Warn,
            format!("{n}% free"),
            "no new workspaces below 20%. See: stellarc-workspaces list",
        ),
        Err(e) => bad("space", Level::Fail, e.0, "look at that disk"),
    });
    for n in projects {
        v.push(match w.project(n).and_then(|p| w.prepared(n, &p)) {
            Ok(_) => ok("project", format!("{n} is ready")),
            Err(e) => bad(
                "project",
                Level::Fail,
                e.0,
                &format!(
                    "describe it in {}/projects/{n}.toml, then: stellarc-workspaces refresh {n}",
                    w.root.display()
                ),
            ),
        });
    }
    v
}

fn space(w: &Workspaces) -> Result<u32> {
    let least = free(&w.trees)?.min(free(&w.root.join("db"))?);
    Ok((least * 100.0) as u32)
}
