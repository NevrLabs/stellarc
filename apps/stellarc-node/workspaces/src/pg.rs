//! Postgres copies: one checked, stopped seed per refresh, and one small server per workspace.
//! Every server here, and every program that works on a copy, runs without network. It still runs as our user and sees
//! our files: this stops a copy from sending, replicating or archiving, not a determined attacker.

use crate::{Database, Error, Result, err, new_id, processes, run, signal, sync, tied};
use std::fs;
use std::io;
use std::os::unix::fs::{DirBuilderExt, MetadataExt};
use std::os::unix::process::CommandExt;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

/// Replaces the original's settings completely: no listening, shipping, replicating or preloaded code.
const CONF: &str = "listen_addresses = ''
unix_socket_permissions = 0700
archive_mode = off
max_wal_senders = 0
max_logical_replication_workers = 0
shared_preload_libraries = ''
shared_buffers = 128MB
log_min_messages = warning
";

fn bin(d: &Database, name: &str) -> Result<Command> {
    let p = PathBuf::from(format!("/usr/lib/postgresql/{}/bin", d.version)).join(name);
    if !p.exists() {
        return err(format!(
            "{} is missing. Install postgresql-{}",
            p.display(),
            d.version
        ));
    }
    Ok(Command::new(p))
}

pub fn installed(d: &Database) -> Result<()> {
    bin(d, "pg_ctl").map(drop)
}
/// Nothing from our own environment: no `PG*` that points somewhere else, and no secrets that a database user could read.
fn clean(c: &mut Command, version: u32) {
    c.env_clear()
        .env(
            "PATH",
            format!("/usr/lib/postgresql/{version}/bin:/usr/bin:/bin"),
        )
        .env("LC_ALL", "C.UTF-8");
}
/// A program for a copy, never for the live database.
fn local(d: &Database, name: &str) -> Result<Command> {
    let mut c = bin(d, name)?;
    clean(&mut c, d.version);
    no_network(&mut c);
    Ok(c)
}

/// The program gets an empty network of its own. If the machine does not allow that, it does not start.
fn no_network(c: &mut Command) -> &mut Command {
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    let (uid_map, gid_map) = (format!("{uid} {uid} 1"), format!("{gid} {gid} 1"));
    // SAFETY: runs in the forked child. It makes one system call and writes three small files.
    unsafe {
        c.pre_exec(move || {
            if libc::unshare(libc::CLONE_NEWUSER | libc::CLONE_NEWNET) != 0 {
                return Err(io::Error::last_os_error());
            }
            fs::write("/proc/self/setgroups", "deny")?;
            fs::write("/proc/self/uid_map", &uid_map)?;
            fs::write("/proc/self/gid_map", &gid_map)
        })
    }
}
/// Can this user give a program a network of its own?
pub fn can_isolate() -> bool {
    run(no_network(&mut Command::new("true"))).is_ok()
}
fn isolated(c: &mut Command) -> Result<String> {
    run(c).map_err(|e| {
        let hint = if can_isolate() {
            ""
        } else {
            ". This machine does not let us cut off its network; run: stellarc-workspaces check"
        };
        Error(format!("{e}{hint}"))
    })
}

/// Every process of a server works in its data folder. Safer than the number in postmaster.pid, which after a restart
/// of the machine can belong to anything. If we cannot tell, that is an error: "stopped" allows copying and deleting.
fn servers(dir: &Path) -> Result<Vec<i32>> {
    if !dir.try_exists()? {
        return Ok(vec![]);
    }
    let dir = dir.canonicalize()?;
    let me = unsafe { libc::geteuid() };
    let mut v = vec![];
    for (pid, p) in processes()? {
        let Some(name) = unless_gone(fs::read(p.join("comm")))? else {
            continue;
        };
        let Some(owner) = unless_gone(fs::metadata(&p))?.map(|m| m.uid()) else {
            continue;
        };
        // The kernel shows a process of ours that hides itself as root's.
        if name != b"postgres\n" || (owner != me && owner != 0) {
            continue;
        }
        let cwd = unless_gone(fs::read_link(p.join("cwd")))
            .map_err(|e| Error(format!("cannot see where database server {pid} works: {e}")))?;
        if cwd.is_some_and(|c| c == dir) {
            v.push(pid);
        }
    }
    Ok(v)
}
fn unless_gone<T>(r: io::Result<T>) -> Result<Option<T>> {
    match r {
        Ok(v) => Ok(Some(v)),
        Err(e) if e.kind() == io::ErrorKind::NotFound || e.raw_os_error() == Some(libc::ESRCH) => {
            Ok(None)
        }
        Err(e) => Err(e.into()),
    }
}

pub fn start(d: &Database, dir: &Path, sock: &Path) -> Result<()> {
    if !servers(dir)?.is_empty() {
        // Perhaps still starting, for a caller that was stopped half-way.
        for _ in 0..600 {
            if run(local(d, "pg_isready")?.arg("-q").arg("-h").arg(sock)).is_ok() {
                return Ok(());
            }
            std::thread::sleep(std::time::Duration::from_millis(200));
        }
        return err(format!(
            "the database server in {} does not answer",
            dir.display()
        ));
    }
    // The kernel takes 107 bytes, and Postgres adds "/.s.PGSQL.5432".
    if sock.as_os_str().len() > 93 {
        return err(format!(
            "{} is too long for a socket. Choose a shorter --root",
            sock.display()
        ));
    }
    // Nobody works in there, so what a hard stop left behind is out of date.
    if sock.try_exists()? {
        fs::remove_dir_all(sock)?;
    }
    let pid = dir.join("postmaster.pid");
    if pid.try_exists()? {
        fs::remove_file(pid)?;
    }
    fs::DirBuilder::new()
        .recursive(true)
        .mode(0o700)
        .create(sock)?;
    let log = dir.join("server.log");
    let mut c = local(d, "pg_ctl")?;
    c.args(["start", "-s", "-w", "-t", "120", "-D"])
        .arg(dir)
        .arg("-l")
        .arg(&log)
        .arg("-o")
        // Read by a shell, and then as a list of quoted folders.
        .arg(format!(
            "-k '\"{}\"'",
            sock.display()
                .to_string()
                .replace('"', "\"\"")
                .replace('\'', r"'\''")
        ));
    isolated(&mut c).map(drop).map_err(|e| {
        let text = fs::read_to_string(&log).unwrap_or_default();
        let tail: Vec<&str> = text.lines().rev().take(3).collect();
        Error(format!(
            "{e}; {}",
            tail.into_iter().rev().collect::<Vec<_>>().join(" / ")
        ))
    })
}

/// Returns only when nothing of the server is left.
pub fn stop(dir: &Path) -> Result<()> {
    let mut asked = false;
    for _ in 0..3000 {
        let running = servers(dir)?;
        if running.is_empty() {
            return Ok(());
        }
        // Only the main process, and only if it is one of those. Without it the others end by themselves.
        let main = fs::read_to_string(dir.join("postmaster.pid"))
            .ok()
            .and_then(|t| t.lines().next()?.trim().parse().ok());
        if let Some(pid) = main.filter(|p| !asked && running.contains(p)) {
            let here = dir.canonicalize()?;
            signal(pid, libc::SIGINT, |p| {
                fs::read_link(p.join("cwd")).is_ok_and(|c| c == here)
            });
            asked = true;
        }
        std::thread::sleep(std::time::Duration::from_millis(20));
    }
    err(format!(
        "the database server in {} does not stop",
        dir.display()
    ))
}

/// The folders a refresh may leave behind if it is interrupted.
pub fn parts(seed: &Path) -> [PathBuf; 2] {
    [seed.to_owned(), seed.with_extension("raw")]
}

fn configure(dir: &Path) -> Result<()> {
    fs::write(dir.join("postgresql.conf"), CONF)?;
    fs::write(dir.join("postgresql.auto.conf"), "")?; // would override ours
    fs::write(dir.join("pg_hba.conf"), "local all all trust\n")?; // the socket's folder belongs to us alone
    fs::write(dir.join("pg_ident.conf"), "")?;
    for f in ["standby.signal", "recovery.signal"] {
        let _ = fs::remove_file(dir.join(f));
    }
    Ok(())
}

/// Copies the live database into `seed`: consistent, masked if asked for, checked and stopped.
pub fn prepare(d: &Database, seed: &Path, sock: &Path) -> Result<()> {
    let [_, raw] = parts(seed);
    let outside = run(bin(d, "psql")?.args(["-XAtw", "-d", &d.source, "-c"]).arg(
        "select count(*) from pg_tablespace where spcname not in ('pg_default', 'pg_global')",
    ))?;
    if outside != "0" {
        return err(
            "this server keeps data outside its own folder (tablespaces), which is not supported",
        );
    }
    run(bin(d, "pg_basebackup")?
        .args(["-w", "-X", "stream", "-c", "fast", "-d", &d.source, "-D"])
        .arg(&raw))?;
    run(bin(d, "pg_verifybackup")?.arg("-q").arg(&raw))?;
    configure(&raw)?;
    start(d, &raw, sock)?;
    let on = |mut c: Command| {
        c.env("PGHOST", sock)
            .env("PGPORT", "5432")
            .env("PGUSER", &d.superuser)
            .env("PGDATABASE", &d.name);
        c
    };
    if let Some(mask) = &d.mask {
        let mut sh = Command::new("sh");
        clean(&mut sh, d.version);
        no_network(sh.args(["-c", mask]));
        isolated(&mut on(sh)).map_err(|e| Error(format!("mask: {e}")))?;
        // Old rows, other databases and logs stay in the copied files. So only the masked content moves on, into new ones.
        let new_sock = sock.join("new");
        // The live roles come in next, and none of them may have this name.
        let owner = format!("stellarc_{}", new_id()?);
        run(local(d, "initdb")?
            .args([
                "-U",
                &owner,
                "-A",
                "trust",
                "-E",
                "UTF8",
                "--no-instructions",
                "-D",
            ])
            .arg(seed))?;
        configure(seed)?;
        start(d, seed, &new_sock)?;
        let into = || -> Result<Command> {
            let mut c = local(d, "psql")?;
            c.args([
                "-Xq",
                "-v",
                "ON_ERROR_STOP=1",
                "-U",
                &owner,
                "-d",
                "template1",
                "-h",
            ])
            .arg(&new_sock);
            Ok(c)
        };
        let mut roles = local(d, "pg_dumpall")?;
        roles.args(["--roles-only", "--no-role-passwords"]);
        pipe(on(roles), into()?)?;
        let mut data = local(d, "pg_dump")?;
        data.args(["--create", "--clean", "--if-exists"]);
        pipe(on(data), into()?)?;
        run(on(local(d, "vacuumdb")?)
            .args(["-q", "--analyze-only", "-h"])
            .arg(&new_sock))?;
        stop(&raw)?;
        check(d, &new_sock)?;
        stop(seed)?;
        fs::remove_dir_all(&raw)?;
    } else {
        check(d, sock)?;
        stop(&raw)?;
        fs::rename(&raw, seed)?;
    }
    sync(seed)
}

/// Reads every table, and compares every B-tree index (the usual kind) with its table. Other kinds are not checked.
fn check(d: &Database, sock: &Path) -> Result<()> {
    run(local(d, "pg_amcheck")?
        .args([
            "--all",
            "--install-missing",
            "--heapallindexed",
            "-U",
            &d.superuser,
            "-h",
        ])
        .arg(sock))
    .map(drop)
    .map_err(|e| Error(format!("the copy is damaged: {e}")))
}

fn pipe(mut from: Command, mut to: Command) -> Result<()> {
    let mut a = tied(&mut from)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .spawn()?;
    let out = a.stdout.take().ok_or_else(|| Error("no output".into()))?;
    let b = tied(&mut to)
        .stdin(out)
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .output();
    // It still holds the reading end. With that open, an export whose import failed would wait for ever.
    drop(to);
    let a = a.wait()?;
    let b = b?;
    if a.success() && b.status.success() {
        return Ok(());
    }
    let text = String::from_utf8_lossy(&b.stderr);
    err(format!(
        "moving the masked data failed: export {a}, import {}: {}",
        b.status,
        text.lines().next().unwrap_or_default()
    ))
}
