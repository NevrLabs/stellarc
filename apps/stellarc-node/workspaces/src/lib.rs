//! Gives every agent run its own copy of a repo and its database.
//!
//! No service, and never root: the Stellarc daemon runs the `stellarc-workspaces` binary and reads its JSON.
//! State is one small file per workspace. It says where the workspace *should* be; [`Workspaces::settle`] makes the
//! disk match. Every change is "write the state, then settle", so a crash at any point is finished by the next call.

pub mod check;
mod pg;

use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

/// Says which folder this is, see [`Workspaces::open`].
const MARKER: &str = ".stellarc-workspaces.json";
const HOUR: u64 = 3600;
const IDLE_LIMIT: u64 = 24 * HOUR;
const TRASH_LIMIT: u64 = 14 * 24 * HOUR;
/// One sweep never adds more than this, so a clock that jumps ahead cannot empty the trash.
const MAX_STEP: u64 = 24 * HOUR;
/// Below this share of free space no new workspace is made.
const MIN_FREE: f64 = 0.20;

#[derive(Debug)]
pub struct Error(pub String);
pub type Result<T> = std::result::Result<T, Error>;

impl std::fmt::Display for Error {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for Error {}
impl From<std::io::Error> for Error {
    fn from(e: std::io::Error) -> Self {
        Error(e.to_string())
    }
}
impl From<serde_json::Error> for Error {
    fn from(e: serde_json::Error) -> Self {
        Error(e.to_string())
    }
}

pub(crate) fn err<T>(m: impl Into<String>) -> Result<T> {
    Err(Error(m.into()))
}

/// If we are killed, so is this program, and does not go on working behind the next call's back. Not what it starts itself:
/// database servers are found by their folder, and a set-up or mask script only works on a copy that nobody uses yet.
pub(crate) fn tied(cmd: &mut Command) -> &mut Command {
    let us = std::process::id().cast_signed();
    // SAFETY: two system calls in the forked child.
    unsafe {
        cmd.pre_exec(move || {
            if libc::prctl(libc::PR_SET_PDEATHSIG, libc::SIGKILL) != 0 {
                return Err(std::io::Error::last_os_error());
            }
            // We were killed before it was set.
            if libc::getppid() == us {
                Ok(())
            } else {
                Err(std::io::Error::from_raw_os_error(libc::ESRCH))
            }
        })
    }
}
/// Runs a program to its end. Its error output becomes our error.
pub(crate) fn run(cmd: &mut Command) -> Result<String> {
    let name = cmd.get_program().to_string_lossy().into_owned();
    let out = tied(cmd)
        .stdin(Stdio::null())
        .output()
        .map_err(|e| Error(format!("cannot run {name}: {e}")))?;
    if out.status.success() {
        return Ok(String::from_utf8_lossy(&out.stdout).trim().to_owned());
    }
    let text = String::from_utf8_lossy(&out.stderr);
    let tail: Vec<&str> = text.trim().lines().rev().take(6).collect();
    err(format!(
        "{name} failed ({}): {}",
        out.status,
        tail.into_iter().rev().collect::<Vec<_>>().join(" / ")
    ))
}

/// What a person sets up per project, in `<root>/projects/<name>.toml`.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Project {
    /// Anything `git clone` takes.
    pub repo: String,
    #[serde(rename = "ref", default = "main_ref")]
    pub git_ref: String,
    /// Run in the fresh checkout, for example `bun install`.
    pub setup: Option<String>,
    pub database: Option<Database>,
}
fn main_ref() -> String {
    "main".into()
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Debug)]
#[serde(deny_unknown_fields)]
pub struct Database {
    pub version: u32,
    /// libpq connection string of the live database. Keep the password in `~/.pgpass`.
    pub source: String,
    /// The database inside that server which agents use.
    pub name: String,
    #[serde(default = "postgres_user")]
    pub superuser: String,
    /// Run on the copy before any agent sees it, with PGHOST, PGUSER and PGDATABASE set and without network.
    pub mask: Option<String>,
}
fn postgres_user() -> String {
    "postgres".into()
}

#[derive(Serialize, Deserialize, Clone, Copy, PartialEq, Eq, Debug)]
#[serde(rename_all = "snake_case")]
pub enum Status {
    Creating,
    Active,
    Trash,
    Deleting,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Workspace {
    pub id: String,
    /// The caller's name for the run. Asking again with the same one returns the same workspace.
    pub run: String,
    pub project: String,
    pub status: Status,
    pub created: u64,
    /// Seconds without use while active, seconds in the trash after that.
    pub idle: u64,
    /// Up to when `idle` was counted. Both are always written together, so no time counts twice.
    pub counted: u64,
    pub keep: bool,
    /// The newest attempt that was given this workspace.
    pub attempt: u64,
    /// The settings its database was made with.
    pub database: Option<Database>,
    /// The run whose files this one started from, if any.
    pub from: Option<String>,
}

impl Workspace {
    fn set(&mut self, status: Status) {
        (self.status, self.idle, self.counted) = (status, 0, now());
    }
}

/// What the caller hands to the agent.
#[derive(Serialize, Debug)]
pub struct Ready {
    pub id: String,
    pub path: PathBuf,
    pub env: BTreeMap<String, String>,
    pub created: bool,
}

#[derive(Serialize)]
pub struct Overview {
    pub workspaces: Vec<Workspace>,
    /// Folders nobody has a record of. Reported, never deleted.
    pub unknown: Vec<PathBuf>,
    /// Clean-ups that did not work. They are tried again at every call.
    pub problems: Vec<String>,
    pub free_percent: BTreeMap<PathBuf, u32>,
}

/// The current prepared copies of a project.
#[derive(Serialize, Deserialize, Default)]
struct Current {
    repo: Option<String>,
    database: Option<Seed>,
}
#[derive(Serialize, Deserialize)]
struct Seed {
    id: String,
    made_with: Database,
}

/// Written before a prepared copy is made, so a half-made one is known to be ours.
#[derive(Serialize, Deserialize)]
struct Prepared {
    id: String,
    project: String,
}

pub struct Workspaces {
    /// Records, project files, sockets and, if its disk can share space between copies, the databases.
    root: PathBuf,
    /// The btrfs folder with the repos. `root/trees` links to it.
    trees: PathBuf,
}

impl Workspaces {
    /// `volume` is any folder on btrfs that belongs to this user. It is needed once; after that `root` remembers it.
    pub fn open(root: impl Into<PathBuf>, volume: Option<&Path>) -> Result<Self> {
        // Postgres refuses to run as root, and nothing here needs it.
        if unsafe { libc::geteuid() } == 0 {
            return err("run this as the user the agents run as, not as root");
        }
        let private = |d: &Path| fs::DirBuilder::new().recursive(true).mode(0o700).create(d);
        let mut s = Workspaces {
            root: root.into(),
            trees: PathBuf::new(),
        };
        private(&s.root.join("state"))?;
        s.root = s.root.canonicalize()?;
        let _lock = s.lock("open")?;
        let link = s.root.join("trees");
        // The folder and we carry the same ID. A path alone proves nothing: when the volume is not mounted, there is
        // still an empty folder, perhaps on btrfs too.
        let ours = s.root.join("volume.json");
        let mut known: Option<String> = read_or_default(&ours)?;
        if let Some(v) = volume {
            let v = v
                .canonicalize()
                .map_err(|e| Error(format!("{}: {e}", v.display())))?;
            on_btrfs(&v)?;
            let theirs: Option<String> = read_or_default(&v.join(MARKER))?;
            if known.is_none() {
                let id = theirs.clone().map_or_else(new_id, Ok)?;
                if theirs.is_none() {
                    write(&v.join(MARKER), &id)?;
                }
                known = Some(id);
                write(&ours, &known)?;
            } else if known != theirs {
                return err(format!(
                    "the copies are already in another folder, last seen at {}. {} is not that one. Only if those copies are gone for good, or there never were any: delete {} and try again",
                    fs::read_link(&link).unwrap_or_default().display(),
                    v.display(),
                    ours.display()
                ));
            }
            // It may have moved.
            if fs::read_link(&link).ok().as_ref() != Some(&v) {
                let new = s.root.join("trees.new");
                let _ = fs::remove_file(&new);
                std::os::unix::fs::symlink(&v, &new)?;
                fs::rename(new, &link)?;
            }
        }
        if known.is_none() {
            return err(
                "no folder for the copies yet. It must be on btrfs and yours. Say which once: stellarc-workspaces check --volume DIR",
            );
        }
        let at = fs::read_link(&link).unwrap_or_default();
        let there: Option<String> = read_or_default(&at.join(MARKER))?;
        if there != known {
            return err(format!(
                "the folder with the copies is not at {}. Is it mounted? If it moved: stellarc-workspaces check --volume DIR",
                at.display()
            ));
        }
        s.trees = at.canonicalize()?;
        on_btrfs(&s.trees)?;
        let db = s.root.join("db");
        if db.symlink_metadata().is_err() {
            if reflinks(&s.root)? {
                private(&db)?;
            } else {
                // Slower for databases than XFS, but the copies are instant there too.
                private(&s.trees.join("db"))?;
                std::os::unix::fs::symlink("trees/db", &db)?;
            }
        }
        for d in [
            "state",
            "projects",
            "sock",
            "trees/agents",
            "trees/trash",
            "trees/bases",
            "db/run",
            "db/trash",
            "db/seeds",
        ] {
            private(&s.root.join(d))?;
        }
        Ok(s)
    }

    fn tree(&self, id: &str, trash: bool) -> PathBuf {
        self.trees
            .join(if trash { "trash" } else { "agents" })
            .join(id)
    }
    fn db(&self, id: &str, trash: bool) -> PathBuf {
        self.root
            .join(if trash { "db/trash" } else { "db/run" })
            .join(id)
    }
    fn base(&self, id: &str) -> PathBuf {
        self.trees.join("bases").join(id)
    }
    fn seed(&self, id: &str) -> PathBuf {
        self.root.join("db/seeds").join(id)
    }
    fn sock(&self, id: &str) -> PathBuf {
        self.root.join("sock").join(id)
    }
    fn state(&self, name: &str) -> PathBuf {
        self.root.join("state").join(format!("{name}.json"))
    }

    /// ponytail: one lock for the whole machine. Snapshots take milliseconds; use one per workspace if that hurts.
    fn lock(&self, name: &str) -> Result<File> {
        let f = File::create(self.root.join("state").join(format!("{name}.lock")))?;
        f.lock()?;
        Ok(f)
    }

    pub fn project(&self, name: &str) -> Result<Project> {
        if name.is_empty()
            || name.len() > 40
            || !name
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
        {
            return err("a project name has only a-z, 0-9 and -");
        }
        let p = self.root.join("projects").join(format!("{name}.toml"));
        let text = fs::read_to_string(&p).map_err(|e| Error(format!("{}: {e}", p.display())))?;
        toml::from_str(&text).map_err(|e| Error(format!("{}: {}", p.display(), e.message())))
    }

    fn workspaces(&self) -> Result<Vec<Workspace>> {
        let mut v = self.records("ws-", |w: &Workspace| &w.id)?;
        v.sort_by(|a, b| (a.created, &a.id).cmp(&(b.created, &b.id)));
        Ok(v)
    }
    /// A record that cannot be read, or that is not about what its name says, stops everything: we would act on the wrong files.
    fn records<T: for<'a> Deserialize<'a>>(
        &self,
        prefix: &str,
        id: fn(&T) -> &String,
    ) -> Result<Vec<T>> {
        let mut v = vec![];
        for e in fs::read_dir(self.root.join("state"))? {
            let p = e?.path();
            let file = p
                .file_name()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            let Some(name) = file
                .strip_prefix(prefix)
                .and_then(|n| n.strip_suffix(".json"))
            else {
                continue;
            };
            let record: T = read(&p)?;
            if !is_id(name) || id(&record) != name {
                return err(format!(
                    "{} is not the record its name says. Nothing was changed",
                    p.display()
                ));
            }
            v.push(record);
        }
        Ok(v)
    }
    fn save(&self, w: &Workspace) -> Result<()> {
        write(&self.state(&format!("ws-{}", w.id)), w)
    }
    /// Finishes what was interrupted for this one, or says why it cannot. Never returns one that is on its way out.
    fn find(&self, which: impl Fn(&Workspace) -> bool) -> Result<Option<Workspace>> {
        let Some(w) = self.workspaces()?.into_iter().find(which) else {
            return Ok(None);
        };
        self.settle(&w)?;
        Ok(Some(w).filter(|w| matches!(w.status, Status::Active | Status::Trash)))
    }
    fn named(&self, name: &str) -> Result<Option<Workspace>> {
        match self.find(|w| w.run == name)? {
            Some(w) => Ok(Some(w)),
            None => self.find(|w| w.id == name),
        }
    }

    /// Returns the workspace of this run, making it if needed. Safe to repeat.
    /// `from` is an earlier, finished run whose files and data to start from (its database server is stopped for the copy).
    /// If it is gone, the project's prepared copy is used.
    /// `attempt` makes this the only attempt: whatever an earlier one left running is ended, and from now on an earlier
    /// one that comes late is refused.
    pub fn ensure(
        &self,
        project: &str,
        run_name: &str,
        from: Option<&str>,
        attempt: Option<u64>,
    ) -> Result<Ready> {
        if run_name.is_empty() || run_name.len() > 300 || run_name.chars().any(char::is_control) {
            return err("a run needs a name of 1 to 300 plain characters");
        }
        let p = self.project(project)?;
        let _lock = self.lock("all")?;
        let found = self.find(|w| w.run == run_name)?;
        let created = found.is_none();
        let w = match found {
            Some(w) if w.project != project => {
                return err(format!("{run_name:?} belongs to project {}", w.project));
            }
            Some(mut w) => {
                if let Some(n) = attempt {
                    if n < w.attempt {
                        return err(format!(
                            "attempt {n} of {run_name:?} comes too late: attempt {} has the workspace",
                            w.attempt
                        ));
                    }
                    // Asking again for the attempt that has it already ends nothing.
                    if n > w.attempt {
                        end_agents(&w.id)?;
                        w.attempt = n;
                    }
                }
                // Asked for again after a long pause: back from the trash, with everything in it.
                w.set(Status::Active);
                self.save(&w)?;
                self.settle(&w)?;
                if !self.tree(&w.id, false).is_dir() {
                    return err(format!(
                        "the files of {} are gone from {}",
                        w.id,
                        self.tree(&w.id, false).display()
                    ));
                }
                w
            }
            None => {
                let mut w = self.create(project, run_name, &p, from)?;
                w.attempt = attempt.unwrap_or(0);
                self.save(&w)?;
                w
            }
        };
        let mut env = BTreeMap::from([(MARK.into(), w.id.clone())]);
        if let Some(d) = &w.database {
            let sock = self.sock(&w.id);
            pg::start(d, &self.db(&w.id, false), &sock)?;
            env.insert(
                "DATABASE_URL".into(),
                format!(
                    "postgresql://{}@/{}?host={}&port=5432",
                    encode(&d.superuser),
                    encode(&d.name),
                    encode(&sock.display().to_string()).replace("%2F", "/")
                ),
            );
        }
        Ok(Ready {
            path: self.tree(&w.id, false),
            id: w.id,
            env,
            created,
        })
    }

    /// The prepared copies that new workspaces start from, if they fit the project's current settings.
    fn prepared(&self, project: &str, p: &Project) -> Result<(PathBuf, Option<PathBuf>)> {
        let refresh = format!("Run: stellarc-workspaces refresh {project}");
        let c: Current = read_or_default(&self.state(&format!("project-{project}")))?;
        let Some(tree) = c.repo.map(|id| self.base(&id)).filter(|t| t.is_dir()) else {
            return err(format!("{project} is not prepared yet. {refresh}"));
        };
        let data = match (&p.database, c.database) {
            (None, _) => None,
            (Some(_), None) => {
                return err(format!(
                    "the database of {project} is not prepared yet. {refresh}"
                ));
            }
            // Above all: never hand out an unmasked copy once a mask is asked for.
            (Some(d), Some(s)) if s.made_with != *d => {
                return err(format!(
                    "the database settings of {project} changed since its copy was prepared. {refresh}"
                ));
            }
            (Some(d), Some(s)) => {
                pg::installed(d)?;
                let seed = self.seed(&s.id);
                if fs::read_to_string(seed.join("PG_VERSION"))
                    .unwrap_or_default()
                    .trim()
                    != d.version.to_string()
                {
                    return err(format!(
                        "the prepared database of {project} is gone from {}. {refresh}",
                        seed.display()
                    ));
                }
                Some(seed)
            }
        };
        Ok((tree, data))
    }

    fn create(
        &self,
        project: &str,
        run_name: &str,
        p: &Project,
        from: Option<&str>,
    ) -> Result<Workspace> {
        for d in ["trees", "db"] {
            let free = free(&self.root.join(d))?;
            if free < MIN_FREE {
                let trash = self
                    .workspaces()?
                    .iter()
                    .filter(|w| w.status == Status::Trash)
                    .count();
                return err(format!(
                    "only {:.0}% free in {}, so no new workspace. {trash} in the trash: see `stellarc-workspaces list`, then `stellarc-workspaces delete <id>`",
                    free * 100.0,
                    self.root.join(d).display()
                ));
            }
        }
        let old = match from {
            Some(f) => self.named(f)?.filter(|w| w.project == project),
            None => None,
        };
        let (tree, data) = match &old {
            Some(o) => {
                let trash = o.status == Status::Trash;
                let tree = self.tree(&o.id, trash);
                if let Some(pid) = users(&o.id, &tree)?.first() {
                    return err(format!(
                        "process {pid} still works in {}, so it cannot be copied",
                        o.run
                    ));
                }
                if o.database != p.database {
                    return err(format!(
                        "{} was made with other database settings than {project} has now",
                        o.run
                    ));
                }
                (tree, o.database.as_ref().map(|_| self.db(&o.id, trash)))
            }
            None => self.prepared(project, p)?,
        };
        let mut w = Workspace {
            id: new_id()?,
            run: run_name.into(),
            project: project.into(),
            status: Status::Creating,
            created: now(),
            idle: 0,
            counted: now(),
            keep: false,
            attempt: 0,
            database: p.database.clone(),
            from: old.map(|o| o.run),
        };
        self.save(&w)?;
        let made = (|| {
            let to = self.tree(&w.id, false);
            snapshot(&tree, &to)?;
            run(git(&to).args(["switch", "-q", "-c", &format!("stellarc/{}", w.id)]))?;
            sync(&to)?;
            if let Some(data) = &data {
                pg::stop(data)?;
                copy(data, &self.db(&w.id, false))?;
            }
            w.status = Status::Active;
            self.save(&w)
        })();
        if made.is_err() {
            w.status = Status::Creating;
            let _ = self.save(&w).and_then(|()| self.settle(&w));
        }
        made.map(|()| w)
    }

    /// Makes the disk match the record. Everything here can be repeated after a crash.
    fn settle(&self, w: &Workspace) -> Result<()> {
        let (tree, tree_trash) = (self.tree(&w.id, false), self.tree(&w.id, true));
        let (db, db_trash) = (self.db(&w.id, false), self.db(&w.id, true));
        match w.status {
            Status::Active => {
                if tree_trash.try_exists()? && !tree.try_exists()? {
                    read_only(&tree_trash, false)?;
                    fs::rename(&tree_trash, &tree)?;
                }
                if db_trash.try_exists()? && !db.try_exists()? {
                    fs::rename(&db_trash, &db)?;
                }
            }
            Status::Trash => {
                pg::stop(&db)?;
                if tree.try_exists()? {
                    fs::rename(&tree, &tree_trash)?;
                }
                if tree_trash.try_exists()? {
                    read_only(&tree_trash, true)?;
                }
                if db.try_exists()? {
                    fs::rename(&db, &db_trash)?;
                }
            }
            // Creating: the caller never got it, so there is no work in it.
            Status::Creating | Status::Deleting => {
                pg::stop(&db)?;
                self.forget(
                    &format!("ws-{}", w.id),
                    &[tree, tree_trash, db, db_trash, self.sock(&w.id)],
                )?;
            }
        }
        Ok(())
    }
    /// The record goes last, and only once the disk cannot bring the folders back after a power cut.
    fn forget(&self, record: &str, folders: &[PathBuf]) -> Result<()> {
        for d in folders {
            remove(d)?;
        }
        sync(&self.trees)?;
        sync(&self.root.join("db"))?;
        Ok(fs::remove_file(self.state(record))?)
    }
    /// One workspace that cannot be cleaned up must not stop work on the others.
    fn settle_all(&self) -> Result<Vec<String>> {
        Ok(self
            .workspaces()?
            .iter()
            .filter_map(|w| self.settle(w).err().map(|e| format!("{}: {e}", w.id)))
            .collect())
    }

    fn change(
        &self,
        name: &str,
        f: impl FnOnce(&mut Workspace) -> Result<()>,
    ) -> Result<Workspace> {
        let _lock = self.lock("all")?;
        let Some(mut w) = self.named(name)? else {
            return err(format!("no workspace for {name:?}"));
        };
        f(&mut w)?;
        self.save(&w)?;
        self.settle(&w)?;
        Ok(w)
    }

    /// "I am still using this."
    pub fn renew(&self, run: &str) -> Result<Workspace> {
        self.change(run, |w| {
            if w.status != Status::Active {
                return err(format!("{} is in the trash", w.id));
            }
            w.set(Status::Active);
            Ok(())
        })
    }
    /// Never moved to the trash by [`Self::sweep`].
    pub fn keep(&self, run: &str, keep: bool) -> Result<Workspace> {
        self.change(run, |w| {
            w.keep = keep;
            Ok(())
        })
    }
    /// Moves it to the trash, whole and read-only, for 14 days.
    pub fn discard(&self, run: &str) -> Result<Workspace> {
        self.change(run, |w| {
            if let Some(pid) = users(&w.id, &self.tree(&w.id, false))?.first() {
                return err(format!("process {pid} still works in {}", w.id));
            }
            if w.status == Status::Active {
                w.set(Status::Trash);
            }
            Ok(())
        })
    }
    pub fn restore(&self, run: &str) -> Result<Workspace> {
        self.change(run, |w| {
            w.set(Status::Active);
            Ok(())
        })
    }
    /// For good, before the 14 days are over. Only from the trash. This is a person's decision.
    pub fn delete(&self, run: &str) -> Result<Workspace> {
        self.change(run, |w| {
            if w.status != Status::Trash {
                return err(format!(
                    "{} is not in the trash. First: stellarc-workspaces discard {}",
                    w.id, w.id
                ));
            }
            w.status = Status::Deleting;
            Ok(())
        })
    }

    /// Unused for an hour: its database server stops until the next [`Self::ensure`]. For a day: to the trash.
    /// In the trash for 14 days: gone. Call it about once an hour.
    /// What does not work is reported at the end and tried again next time.
    pub fn sweep(&self) -> Result<Vec<Workspace>> {
        let mut problems: Vec<String> = self
            .forget_removed_projects()
            .err()
            .map(|e| e.to_string())
            .into_iter()
            .collect();
        let _lock = self.lock("all")?;
        problems.extend(self.settle_all()?);
        let mut changed = vec![];
        for mut w in self.workspaces()? {
            if !matches!(w.status, Status::Active | Status::Trash) {
                continue;
            }
            let before = w.status;
            let done = (|| {
                let busy =
                    before == Status::Active && !users(&w.id, &self.tree(&w.id, false))?.is_empty();
                age(&mut w, now(), busy);
                self.save(&w)?;
                if w.status != before {
                    self.settle(&w)
                } else if before == Status::Active && w.idle >= HOUR {
                    pg::stop(&self.db(&w.id, false))
                } else {
                    Ok(())
                }
            })();
            match done {
                Err(e) => problems.push(format!("{}: {e}", w.id)),
                Ok(()) if w.status != before => changed.push(w),
                Ok(()) => {}
            }
        }
        problems.dedup();
        if problems.is_empty() {
            Ok(changed)
        } else {
            err(problems.join("\n"))
        }
    }

    /// Whoever deletes a project's file is done with it: its prepared copies go. Workspaces run out as usual.
    fn forget_removed_projects(&self) -> Result<()> {
        let mut names: Vec<String> = {
            let _lock = self.lock("all")?;
            self.records("prepared-", |p: &Prepared| &p.id)?
                .into_iter()
                .map(|p| p.project)
                .collect()
        };
        names.sort();
        names.dedup();
        for p in names {
            let file = self.root.join("projects").join(format!("{p}.toml"));
            if file.try_exists()? {
                continue;
            }
            // Look again under the lock: it may have come back, and been refreshed, while we waited.
            let _refresh = self.lock(&format!("refresh-{p}"))?;
            if file.try_exists()? {
                continue;
            }
            let state = self.state(&format!("project-{p}"));
            if state.try_exists()? {
                fs::remove_file(state)?;
            }
            self.clear_prepared(&p)?;
        }
        Ok(())
    }

    pub fn list(&self) -> Result<Overview> {
        let _lock = self.lock("all")?;
        let problems = self.settle_all()?;
        let workspaces = self.workspaces()?;
        let prepared = self.records("prepared-", |p: &Prepared| &p.id)?;
        let known =
            |id: &str| workspaces.iter().any(|w| w.id == id) || prepared.iter().any(|p| p.id == id);
        let mut unknown = vec![];
        for d in [
            "trees/agents",
            "trees/trash",
            "trees/bases",
            "db/run",
            "db/trash",
            "db/seeds",
        ] {
            for e in fs::read_dir(self.root.join(d))? {
                let e = e?;
                // A refresh that was interrupted leaves <id>.raw; the next one removes it.
                if !known(e.file_name().to_string_lossy().trim_end_matches(".raw")) {
                    unknown.push(e.path());
                }
            }
        }
        let mut free_percent = BTreeMap::new();
        for d in ["trees", "db"] {
            free_percent.insert(
                self.root.join(d),
                (free(&self.root.join(d))? * 100.0) as u32,
            );
        }
        Ok(Overview {
            workspaces,
            unknown,
            problems,
            free_percent,
        })
    }

    /// Prepares fresh copies that new workspaces start from. Slow; existing workspaces are not touched.
    pub fn refresh(&self, project: &str, repo: bool, database: bool) -> Result<()> {
        let p = self.project(project)?;
        let _refresh = self.lock(&format!("refresh-{project}"))?;
        self.clear_prepared(project)?;
        let made = self.prepare(project, &p, repo, database);
        self.clear_prepared(project)?;
        made
    }
    fn prepare(&self, project: &str, p: &Project, repo: bool, database: bool) -> Result<()> {
        let state = self.state(&format!("project-{project}"));
        let mut current: Current = read_or_default(&state)?;
        let new = || -> Result<String> {
            let id = new_id()?;
            write(
                &self.state(&format!("prepared-{id}")),
                &Prepared {
                    id: id.clone(),
                    project: project.into(),
                },
            )?;
            Ok(id)
        };
        if repo {
            let id = new()?;
            prepare_repo(p, &self.base(&id))?;
            current.repo = Some(id);
        }
        if let (true, Some(d)) = (database, &p.database) {
            let id = new()?;
            pg::prepare(d, &self.seed(&id), &self.sock(&id))?;
            current.database = Some(Seed {
                id,
                made_with: d.clone(),
            });
        }
        // Both or neither: new code must not meet the old database.
        write(&state, &current)
    }
    /// Removes half-made and outdated prepared copies. The caller holds the project's refresh lock.
    fn clear_prepared(&self, project: &str) -> Result<()> {
        let _lock = self.lock("all")?;
        let c: Current = read_or_default(&self.state(&format!("project-{project}")))?;
        for g in self.records("prepared-", |p: &Prepared| &p.id)? {
            if g.project != project
                || c.repo.as_ref() == Some(&g.id)
                || c.database.as_ref().is_some_and(|s| s.id == g.id)
            {
                continue;
            }
            let [seed, raw] = pg::parts(&self.seed(&g.id));
            pg::stop(&seed)?;
            pg::stop(&raw)?;
            self.forget(
                &format!("prepared-{}", g.id),
                &[seed, raw, self.base(&g.id), self.sock(&g.id)],
            )?;
        }
        Ok(())
    }
}

/// Always a fresh clone, so nothing from an earlier set-up survives in it.
fn prepare_repo(p: &Project, to: &Path) -> Result<()> {
    run(Command::new("btrfs")
        .args(["-q", "subvolume", "create"])
        .arg(to))?;
    run(Command::new("git")
        .args(["clone", "-q", "--no-checkout", "--"])
        .arg(&p.repo)
        .arg(to))?;
    run(git(to).args(["fetch", "-q", "origin", "--", &p.git_ref]))?;
    run(git(to).args(["checkout", "-q", "-f", "--detach", "FETCH_HEAD"]))?;
    if let Some(c) = &p.setup {
        run(Command::new("sh").args(["-c", c]).current_dir(to))?;
    }
    sync(to)
}

fn age(w: &mut Workspace, now: u64, busy: bool) {
    let step = now.saturating_sub(w.counted).min(MAX_STEP);
    w.counted = now;
    w.idle = if busy || (w.keep && w.status == Status::Active) {
        0
    } else {
        w.idle + step
    };
    let next = match w.status {
        Status::Active if w.idle >= IDLE_LIMIT => Status::Trash,
        Status::Trash if w.idle >= TRASH_LIMIT => Status::Deleting,
        s => s,
    };
    if next != w.status {
        (w.status, w.idle) = (next, 0);
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}
/// For one part of a URL.
fn encode(s: &str) -> String {
    s.bytes()
        .map(|b| match b {
            b'a'..=b'z' | b'A'..=b'Z' | b'0'..=b'9' | b'-' | b'.' | b'_' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}
fn new_id() -> Result<String> {
    let mut b = [0u8; 8];
    File::open("/dev/urandom")?.read_exact(&mut b)?;
    Ok(b.iter().map(|x| format!("{x:02x}")).collect())
}
fn read<T: for<'a> Deserialize<'a>>(p: &Path) -> Result<T> {
    serde_json::from_slice(&fs::read(p)?).map_err(|e| Error(format!("{}: {e}", p.display())))
}
fn read_or_default<T: for<'a> Deserialize<'a> + Default>(p: &Path) -> Result<T> {
    if p.try_exists()? {
        read(p)
    } else {
        Ok(T::default())
    }
}
/// Either the old or the new content survives a power cut, never half of it.
fn write<T: Serialize>(p: &Path, v: &T) -> Result<()> {
    let tmp = p.with_extension("tmp");
    let mut f = File::create(&tmp)?;
    f.write_all(&serde_json::to_vec_pretty(v)?)?;
    f.sync_all()?;
    fs::rename(&tmp, p)?;
    if let Some(d) = p.parent() {
        File::open(d)?.sync_all()?;
    }
    Ok(())
}
fn git(dir: &Path) -> Command {
    let mut c = Command::new("git");
    c.arg("-C").arg(dir);
    c
}
fn snapshot(from: &Path, to: &Path) -> Result<()> {
    run(Command::new("btrfs")
        .args(["-q", "subvolume", "snapshot"])
        .arg(from)
        .arg(to))
    .map(drop)
}
fn read_only(p: &Path, on: bool) -> Result<()> {
    run(Command::new("btrfs")
        .args(["property", "set", "-ts"])
        .arg(p)
        .args(["ro", if on { "true" } else { "false" }]))
    .map(drop)
}
/// Copies a stopped database folder. The files share their space until one side changes them.
fn copy(from: &Path, to: &Path) -> Result<()> {
    run(Command::new("cp")
        .args(["-a", "--reflink=always"])
        .arg(from)
        .arg(to))?;
    sync(to)
}
pub(crate) fn sync(p: &Path) -> Result<()> {
    run(Command::new("sync").arg("-f").arg(p)).map(drop)
}
fn is_id(s: &str) -> bool {
    s.len() == 16 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}
fn remove(p: &Path) -> Result<()> {
    // Only ever a folder named by one of our own IDs.
    let name = p.file_name().unwrap_or_default().to_string_lossy();
    if !is_id(name.strip_suffix(".raw").unwrap_or(&name)) {
        return err(format!("refusing to delete {}", p.display()));
    }
    let ino = match fs::symlink_metadata(p) {
        Ok(m) => m.ino(),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    let is_subvolume = ino == 256 && fs_type(p)? == "btrfs";
    if is_subvolume {
        read_only(p, false)?;
        if run(Command::new("btrfs")
            .args(["-q", "subvolume", "delete"])
            .arg(p))
        .is_ok()
        {
            return Ok(());
        }
    }
    // Some tools leave folders that even their owner may not change.
    let _ = run(Command::new("chmod").args(["-R", "u+rwX"]).arg(p));
    fs::remove_dir_all(p).map_err(|e| Error(format!("cannot delete {}: {e}", p.display())))
}
pub(crate) fn fs_type(p: &Path) -> Result<String> {
    run(Command::new("stat").args(["-f", "-c", "%T"]).arg(p))
}
fn on_btrfs(p: &Path) -> Result<()> {
    if fs_type(p)? == "btrfs" {
        Ok(())
    } else {
        err(format!("{} is not on btrfs", p.display()))
    }
}
/// Can files in this folder share space with their copies?
fn reflinks(dir: &Path) -> Result<bool> {
    let a = dir.join(format!(".probe-{}", new_id()?));
    let b = a.with_extension("copy");
    fs::write(&a, [1u8; 8192])?;
    let good = run(Command::new("cp").arg("--reflink=always").arg(&a).arg(&b)).is_ok();
    let _ = (fs::remove_file(a), fs::remove_file(b));
    Ok(good)
}
fn free(p: &Path) -> Result<f64> {
    let out = run(Command::new("df")
        .args(["-B1", "--output=avail,size"])
        .arg(p))?;
    let n: Vec<f64> = out
        .lines()
        .last()
        .unwrap_or_default()
        .split_whitespace()
        .filter_map(|x| x.parse().ok())
        .collect();
    match n[..] {
        [avail, size] if size > 0.0 => Ok(avail / size),
        _ => err(format!("cannot read the free space of {}", p.display())),
    }
}
/// In the environment of every agent, and so of everything it starts.
const MARK: &str = "STELLARC_WORKSPACE";

/// All but ourselves, with their folder in /proc.
pub(crate) fn processes() -> Result<Vec<(i32, PathBuf)>> {
    let mut v = vec![];
    for e in fs::read_dir("/proc")? {
        let e = e?;
        match e.file_name().to_string_lossy().parse::<i32>() {
            Ok(pid) if pid != std::process::id().cast_signed() => v.push((pid, e.path())),
            _ => {}
        }
    }
    Ok(v)
}
/// Looks again while holding on to the process, so a number that was given to a new one in the meantime does no harm.
pub(crate) fn signal(pid: i32, signal: i32, still: impl Fn(&Path) -> bool) {
    // SAFETY: plain system calls; the descriptor is ours alone.
    unsafe {
        let fd = libc::syscall(libc::SYS_pidfd_open, pid, 0);
        let Ok(fd) = i32::try_from(fd) else { return };
        if fd < 0 {
            return; // gone
        }
        let fd = OwnedFd::from_raw_fd(fd);
        if still(&Path::new("/proc").join(pid.to_string())) {
            libc::syscall(
                libc::SYS_pidfd_send_signal,
                fd.as_raw_fd(),
                signal,
                std::ptr::null::<libc::siginfo_t>(),
                0,
            );
        }
    }
}
fn is_marked(proc: &Path, id: &str) -> bool {
    let want = format!("{MARK}={id}");
    fs::read(proc.join("environ")).is_ok_and(|e| e.split(|b| *b == 0).any(|v| v == want.as_bytes()))
}
/// Processes that belong to this workspace's agent, or have their working folder in it.
fn users(id: &str, tree: &Path) -> Result<Vec<i32>> {
    let tree = if tree.try_exists()? {
        tree.canonicalize()?
    } else {
        tree.to_owned()
    };
    let uses = |p: &Path| {
        fs::read_link(p.join("cwd")).is_ok_and(|c| c.starts_with(&tree)) || is_marked(p, id)
    };
    Ok(processes()?
        .into_iter()
        .filter(|(_, p)| uses(p))
        .map(|(pid, _)| pid)
        .collect())
}
/// Ends an agent and all it started. A person who only looks around in the folder is left alone.
fn end_agents(id: &str) -> Result<()> {
    for tenth in 0..100 {
        let mut agents = processes()?;
        agents.retain(|(_, p)| is_marked(p, id));
        if agents.is_empty() {
            return Ok(());
        }
        if tenth == 0 || tenth >= 30 {
            for (pid, _) in agents {
                signal(
                    pid,
                    if tenth == 0 {
                        libc::SIGTERM
                    } else {
                        libc::SIGKILL
                    },
                    |p| is_marked(p, id),
                );
            }
        }
        std::thread::sleep(std::time::Duration::from_millis(100));
    }
    err(format!("an earlier attempt in {id} does not stop"))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn ws(status: Status) -> Workspace {
        Workspace {
            id: "0".into(),
            run: "r".into(),
            project: "p".into(),
            status,
            created: 0,
            idle: 0,
            counted: 0,
            keep: false,
            attempt: 0,
            database: None,
            from: None,
        }
    }

    #[test]
    fn ages_into_the_trash_and_out() {
        let mut w = ws(Status::Active);
        age(&mut w, IDLE_LIMIT - 1, false);
        assert_eq!(w.status, Status::Active);
        age(&mut w, IDLE_LIMIT - 1, false); // the same time again, as after a sweep that failed
        assert_eq!((w.status, w.idle), (Status::Active, IDLE_LIMIT - 1));
        age(&mut w, IDLE_LIMIT, false);
        assert_eq!((w.status, w.idle), (Status::Trash, 0));
        age(&mut w, 0, false); // a clock that goes back
        assert_eq!((w.status, w.idle, w.counted), (Status::Trash, 0, 0));
        for day in 1..14 {
            age(&mut w, day * MAX_STEP, false);
        }
        assert_eq!(w.status, Status::Trash);
        age(&mut w, 5000 * MAX_STEP, false); // years ahead counts as one day
        assert_eq!(w.status, Status::Deleting);
    }

    #[test]
    fn work_in_progress_and_kept_work_stay() {
        let mut w = ws(Status::Active);
        age(&mut w, IDLE_LIMIT, true);
        assert_eq!((w.status, w.idle), (Status::Active, 0));
        w.keep = true;
        age(&mut w, 2 * IDLE_LIMIT, false);
        assert_eq!(w.status, Status::Active);
    }

    #[test]
    fn deletes_only_folders_named_by_an_id() {
        for p in [
            "/",
            "/srv/agents",
            "/srv/agents/agents",
            "/x/..",
            "/x/0123456789abcde",
            "/x/0123456789abcdeg",
            "/x/0123456789abcdef.x",
        ] {
            assert!(remove(Path::new(p)).is_err(), "{p}");
        }
        assert!(remove(Path::new("/nowhere/0123456789abcdef")).is_ok());
    }
}
