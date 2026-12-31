# Destructive-op inspection contracts — inspect before the cascade, persist the record atomically, one boundary for every caller (NEVR-1171)

> **Status:** Pinned 2026-12-16 (NEVR-1171, from the 2026-12-16 competitors
> scout report NEVR-1168, PR #514 — squash-merged to `dev` as `c2b3969a` —
> and its NEVR-1169 triage; the scout's ADOPT Proposal 2, adopted as filed
> with four triage precisions, carried below). Pattern:
> [scope-roots.md](./scope-roots.md) (NEVR-603, PR #250) is the landed
> in-tree reference for the sourced, pre-registered scout-doc pattern;
> `machine-credential-contracts.md` (NEVR-1067, the doc whose shape this
> doc follows) rides open PR #476, not yet in-tree — its M4 amendment set
> the pure-pre-registration narrowing that precision 4 carries. Seams
> re-read on `effect/v4` at `6785b0c1` (the filing HEAD, still HEAD at
> pickup): every file:line below is that commit's.

> **What this is.** The disposal half of every destructive mutation on the
> kaneo-legacy object graph, pinned as law **before the inspection surface
> exists** — the pin-before-the-surface pattern (F4/F5/F6/E5–E12 in
> [agent-view-lifecycle-contracts.md][lifecycle]; M4 in
> machine-credential-contracts.md). The seams are live and verified below
> — the controllers, the scheduler, the schema cascades — but the
> inspection lane they must one day ride does not exist anywhere in the
> tree. The day it lands, on any surface, it is born pinned; the
> alternative is that it lands per-surface, and the per-surface patch is
> the exact shape DI3 exists to kill. Sibling law docs keep their own
> ground: [agent-view-lifecycle-contracts.md][lifecycle] and
> [agent-view-contracts.md](./agent-view-contracts.md) own the agent-view
> render and interaction halves; this doc owns what a destructive
> operation must inspect, record, and route through before it destroys.

> **Provenance.** Paseo #13413 (merged 2026-12-16T03:52:25Z, +11,350/−1,936,
> 118 files, "Check what archiving or removing a project would lose, let
> plugins warn, and dispose managed folders" — title, merge time, and diff
> size re-pulled via the GitHub API at pin time) shipped the disposal law
> release-grade in five phases: one read-only pre-mutation inspection that
> decides what an archive or project removal would lose, per-backing
> disposal ownership (`WorkspaceBacking`: each backing inspects and
> disposes itself), plugin warnings that block, unattended callers routed
> through the same non-forced boundary, CLI exit 1 + structured warnings +
> `--force`. The motivating failure is the doctrine's own words,
> body-verified at triage: "It warned about uncommitted changes even when
> another workspace kept the worktree… It showed the same text for the
> last workspace, where the changes really were deleted" — a warning
> surface that had drifted from the truth in both directions, identical
> text for opposite outcomes. Corroboration, per the scout report:
> Multica #12865 (GC/Storage cleanup preserves Git work); Plane
> SECU-261/SECU-315 (deletion blast radius, 2026-12-10).

> **How to use.** Every law carries its precedent, the seam it
> pre-registers against, and named regression play(s) in the
> `destructive:` namespace. The plays are pre-registered only —
> red-when-broken at implementation time, **not implemented now**, and no
> test lands with this doc (precision 4). At implementation time each
> play is demonstrated **red when the law is broken, green when it
> holds** — sabotage-and-revert — and stays in the suite as the law's
> guard. Briefs for the destructive-op issues quote these laws as
> acceptance criteria and link this doc; they do not fork them.

> **Namespace.** DI1–DI5 are **this doc's** law ids — the per-doc
> law-namespace pattern (B/E/F/G/H in
> [agent-view-lifecycle-contracts.md][lifecycle]; M in
> machine-credential-contracts.md). They are unrelated to any milestone,
> phase, or issue numbering of the same shape elsewhere.

## The pre-registration moment

The object graph is still countable by hand, and every destructive path
on it destroys blind. Verified at `6785b0c1`:

1. **Board delete is a raw cascade.** `deleteBoard`
   (`packages/kaneo-legacy/src/board/controllers/delete-board.ts`, :7-22)
   fetches the board for authz (`:8`), issues `db.delete(boardTable)`
   (`:10-13`), and returns the pre-delete board row (`:21`) — the FK
   cascades do the rest, with no inspection, no post-condition, and no
   event. The route: `board/index.ts:242` (operationId `deleteBoard`),
   controller call at `:260`. The blast radius is schema-level: 84
   `onDelete: "cascade"` references across `database/schema.ts`, of which
   **9 reference `boardTable.id`** — `boardKeyAliasTable.boardId` (`:591`),
   `columnTable.boardId` (`:934-939`), `workflowRuleTable.boardId`
   (`:961-966`), `milestoneTable.boardId` (`:995`),
   `taskTable.boardId` (`:1024-1029`), `flagTypeTable.boardId` (`:1108`),
   `assetTable.boardId` (`:1302`), `githubIntegrationTable.boardId`
   (`:1620`), `integrationTable.boardId` (`:1644`) — and, transitively
   through the task cascade, the **13 references to `taskTable.id`**
   (`projectTicketTable.taskId` `:783`, `taskFlagTable.taskId` `:1136`,
   `taskReminderSentTable.taskId` `:1192`, `timeEntryTable.taskId`
   `:1220`, `activityTable.taskId` `:1252`, `assetTable.taskId` `:1310`,
   `labelTable.taskId` `:1359`, `taskFollowerTable.taskId` `:1436`,
   `externalLinkTable.taskId` `:1672`, `commentTable.taskId` `:1717`,
   `taskRelationTable.sourceTaskId`/`targetTaskId` `:1748`/`:1754`,
   `taskRepoItemLinkTable.taskId` `:2273`). One call destroys every task
   on the board — live, non-trashed tasks included — with no inspection,
   no warning, no staging: the task trash pipeline is bypassed entirely.
   The relation endpoints are shared rows: a `taskRelationTable` row
   belongs to both of its tasks, so deleting one endpoint silently
   destroys the link for the survivor.

2. **The trash pipeline is the unattended lane.** Entry:
   `delete-task.ts` soft-deletes by stamping `deletedAt`/`deletedBy`
   (`:28-33`; its doc comment `:9-13` names the recycle-bin contract).
   `set-task-archived.ts` writes `archivedAt` (`:50-51` — an orthogonal
   archive axis, never trash; precision 2). Sweep:
   `purge-trashed-tasks.ts` reads each org's `trash_retention_days`
   (`:29-35`, COALESCE 30), selects expired tasks per org (`:55-65`),
   hard-deletes each (`:70-74`), collects `purgedCount`/`purgedTaskIds`
   (`:45-46`, `:77-78`), and returns them (`:86`). The S3 leg:
   `deleteS3Keys(assetKeys).catch(() => {})` at `:80` — fire-and-forget
   (precision 3). `permanently-delete-task.ts` is the same class for a
   single task (hard delete `:19-23`, fire-and-forget S3 `:45-48`). The
   scheduler: `scheduler/index.ts:13` wires
   `new Cron("0 * * * *", purgeExpiredTrashedTasks)` — hourly,
   unattended — and `scheduler/purge-trashed-tasks.ts` logs the count
   only (`:12-14`).

3. **The storage leg's honesty half-exists and is thrown away.**
   `deleteS3Keys` (`storage/cleanup-assets.ts:146-169`) is not itself a
   black hole: it `Promise.allSettled`s each key, collects per-key
   failures, logs them, and returns the settled results. Both destructive
   call sites discard that return value — the per-key fate dies at the
   call boundary, and `.catch(() => {})` swallows any rejection of the
   whole leg. A `console.error` line is a log, not a record: it survives
   no query, feeds no retry, and names nothing in the operation's output.
   The inverse blindness rides the board delete: `assetTable` rows
   cascade away under board/task delete (board-owned `:1302`, task-owned
   `:1310`) while that path never touches the S3 bytes at all — rows
   gone, bytes alive, unrecorded. Partial destruction is invisible today
   in both directions.

4. **The archive surfaces have no inspection contract.**
   `board/controllers/archive-board.ts`, `unarchive-board.ts`,
   `project/controllers/archive-project.ts`, `unarchive-project.ts` —
   the archive axis exists with no pre-mutation inspection anywhere.

That absence is the moment. Paseo's law landed this week; our unattended
purge runs hourly on a cron; every agent run holding delete permissions
is an unattended caller with no warning surface at all.

## The five laws

### DI1 — Inspect before destroy

**Precedent.** Paseo #13413, phase 1: one read-only pre-mutation check run
**before** stopping setups, closing agents, killing terminals, or
archiving records — `WorkspaceBacking` owning its own `inspectDisposal`,
a read-only `workspace.archive.inspect` RPC, and the warning surface
built on the host's inspection, never the client's own reading of state
(the motivating bug was exactly a client-side warning that had drifted
from the truth in both directions).

**Law.** A destructive operation enumerates what its cascade would remove
before issuing it (the `inspectDisposal` shape): the board-delete blast
radius — the nine cascade classes referencing `boardTable.id` and,
transitively through `taskTable`, the thirteen task-child classes (the
inventory above); the task purge's rows and asset keys; the
single-task permanent delete's set. The enumeration is read-only,
completes before the mutation issues, and is the source of every warning
and record the other laws name — a caller's own reading of state is
never the warning surface. Shared rows are named as shared: a relation
row destroyed for one endpoint is a loss the surviving task's side must
see in the enumeration.

**Seam.** The controller layer of every destructive route — and the
inspection's raw material already exists at each site, discarded:
`deleteBoard` reads the board for authz before the delete
(`delete-board.ts:8`); `purgeTrashedTasks` already selects the expired
ids (`purge-trashed-tasks.ts:55-65`); `permanentlyDeleteTask` already
collects the asset keys and memberships before the hard delete
(`permanently-delete-task.ts:15-17`). The reads happen; the enumeration
of what those reads imply is never assembled.

*Regression play (pre-registered — the issue's play (a); its
persisted-record clause co-guards DI2):* `destructive: a deleteBoard run
leaves a persisted record enumerating the destroyed set` — run a
`deleteBoard` over a seeded board with tasks, columns, workflow rules,
and assets; assert the record enumerates the destroyed set (board,
columns, tasks, workflow rules, and every other cascade class) with
counts, and that the enumeration was complete before the delete issued.
Red when the delete issues with no enumeration — today's shape, the raw
`db.delete(boardTable)` at `delete-board.ts:10-13`.

### DI2 — The record outlives the operation

**Precedent.** Paseo #13413: structured warnings at every boundary, CLI
exit 1 with the named losses, "failures are named, not left behind." Our
own collector half: `purgeTrashedTasks` returns `purgedTaskIds`
(`purge-trashed-tasks.ts:86`) — the data exists and dies with the call's
return value.

**Law.** What was destroyed is persisted, atomically with the
destruction. A count is not a record, and `purgedTaskIds` returned to a
caller is not a record (precision 1: the collector exists and dies with
the call — the law line narrows to: the record of what was destroyed
never survives the operation). The record names the destroyed set by
kind and id — rows, asset keys, and the storage leg's per-key fate
(DI5) — and survives the scheduler that ran the purge. Destruction
without record, and record without destruction, are both impossible.

**Seam.** Nothing durable holds a disposal record today. The purge
writes nothing durable at all — no `publishEvent` anywhere in
`purge-trashed-tasks.ts`, and the scheduler logs the count only
(`scheduler/purge-trashed-tasks.ts:12-14`); `deleteBoard` publishes no
event and returns the pre-delete board row (`delete-board.ts:21`);
`permanentlyDeleteTask` publishes `task.permanently_deleted`
(`:31-36`) naming the task itself — not the set its cascades removed,
and not the storage leg's fate. The transaction the law binds the record
to is the one the deletes already ride (`db.delete`,
`purge-trashed-tasks.ts:70-74`).

*Regression play (pre-registered — the issue's play (e)):*
`destructive: the record is written in the same transaction as the
delete` — sabotage the record write inside the destructive transaction;
assert the whole transaction rolls back and the delete does not land
without the record. Red when a delete commits while the record write
failed, was deferred, or never happened — the
destruction-without-record and record-without-destruction shapes.

*Regression play (pre-registered — the issue's play (b)):*
`destructive: a trash purge persists the destroyed task ids and their
asset keys` — drive `purgeTrashedTasks` over seeded expired tasks with
assets; assert a durable record exists after the call and after the
scheduler tick that ran it, holding the destroyed task ids and their
asset keys — not a count, and not a return value. Red when the ids live
only in the return value or the scheduler's log line.

### DI3 — One boundary for every destructive surface

**Precedent.** Paseo #13413's one-set-of-rules: humans and automation
through the same non-forced boundary; project removal inspecting all
workspaces as **one set** before mutating anything and keeping the
project intact if any blocks; per-backing disposal ownership
(`WorkspaceBacking`: each backing inspects and disposes itself, so no
destructive path forgets a medium).

**Law.** Board delete, trash purge, permanent task delete,
archive-then-delete ride the same inspection lane — never per-surface
patches (Paseo's one-set-of-rules line: humans and automation through
the same non-forced boundary). One lane implementation, one record
shape, one blocking vocabulary. A new destructive surface joins the lane
by construction, not by remembering to.

**Seam.** The destructive controllers with zero shared inspection code
today: `delete-board`, `purge-trashed-tasks`,
`permanently-delete-task`, `archive-board`, `archive-project` — the
archive pairs carrying no inspection contract at all.

*Regression play (pre-registered — the issue's plays (a)/(b) read as
one lane):* `destructive: every destructive surface rides one inspection
lane` — assert the board-delete record (play (a)) and the purge record
(play (b)) come from the same inspection implementation and carry the
same record shape and blocking vocabulary. Red when a surface grows its
own surface-local inspect-gate-record — the per-surface patch this law
exists to kill.

### DI4 — Unattended callers get the same surface

**Precedent.** Paseo #13413's unattended rule, per the scout report:
"schedules' `archiveOnFinish`, auto-archive on merge, Hub execution
control, first-turn cleanup — internal callers that used to bypass the
dialog now route through the **same non-forced archive boundary**,
warnings logged or surfaced"; the CLI exits 1 with
`WORKSPACE_ARCHIVE_BLOCKED` + structured warnings without `--force`.

**Law.** The scheduler and agent-initiated deletes hit the same
inspection/blocking boundary a human would. An unattended path may force
past a warning, but never silently skip the inspection. The trash purge
is scheduled automation — `new Cron("0 * * * *",
purgeExpiredTrashedTasks)` (`scheduler/index.ts:13`) — the unattended
caller Paseo's law is about; and every agent run with delete
permissions is an unattended caller with no warning surface at all.

**Seam.** `scheduler/purge-trashed-tasks.ts` (the only caller of the
purge today — grep-verified at pin time: no HTTP route reaches
`purgeTrashedTasks`), and any future agent- or automation-initiated
delete path.

*Regression play (pre-registered — the issue's play (d)):*
`destructive: a blocking inspection surfaces a blockable warning with a
force path, and the scheduler rides the same boundary` — seed a
destructive operation whose inspection finds something blocking; assert
a blockable warning with named losses and a force path on the
interactive route, and the scheduler's unattended path going through the
same boundary (warning logged or surfaced, never a silent skip). Red
when the unattended path bypasses the inspection the interactive path
runs — today's shape: the cron fires `purgeTrashedTasks` with no
boundary at all.

### DI5 — Failure honesty on the storage leg

**Precedent.** Paseo #13413: "failures are named, not left behind" —
`directoryLeftBehind`-class reason codes; the original bug's end state
(teardown complete, folder left behind, failure invisible). Our seam,
both directions: the two `deleteS3Keys` call sites discard the per-key
settled results the function already returns
(`cleanup-assets.ts:146-169`: `Promise.allSettled`, per-key failure
collection, `console.error`) via `.catch(() => {})` —
`purge-trashed-tasks.ts:80`, `permanently-delete-task.ts:47` — and the
board delete's cascade destroys `assetTable` rows (board-owned `:1302`,
task-owned `:1310`) without ever attempting the S3 bytes.

**Law.** A `deleteS3Keys` failure is reported in the record and retried
or surfaced — partial destruction (row gone, bytes alive) is a visible
state, never `catch(() => {})`. The inverse is equally dishonest: rows
destroyed while the bytes are never attempted at all. The settled
results the function already returns are the failure data; the law
binds the call sites to keep them, in the record.

**Seam.** Both fire-and-forget call sites (`purge-trashed-tasks.ts:80`,
`permanently-delete-task.ts:47`), and any destructive path whose
cascade removes asset rows.

*Regression play (pre-registered — the issue's play (c)):*
`destructive: a forced deleteS3Keys failure appears in the record, never
swallowed` — force `deleteS3Keys` to fail for a subset of keys during a
purge; assert the failed keys appear in the disposal record as failures,
the partial state (row gone, bytes alive) is visible, and the failure is
retried or surfaced. Red when the failure vanishes into
`.catch(() => {})` — today's shape at `purge-trashed-tasks.ts:80`.

## Corrections carried from triage (NEVR-1169)

So no later doc repeats them — the scout report's claims, narrowed at
triage and carried into the laws above:

1. The report's "no record naming what was destroyed" is exact as to
   persistence, but the controller DOES return `purgedTaskIds` — the
   collector exists and dies with the call's return value; nothing
   durable holds it. The law line narrows to: the record of what was
   destroyed never survives the operation (DI2).
2. The trash pipeline's entry point is `delete-task.ts` (`deletedAt`);
   `set-task-archived.ts` writes `archivedAt` — an orthogonal archive
   axis, not trash. Cite the right file: the purge seam is
   `purge-trashed-tasks.ts`, not the archive setter.
3. The S3 leg's failure swallow is the verbatim
   `deleteS3Keys(assetKeys).catch(() => {})` at
   `purge-trashed-tasks.ts:80` — partial destruction (DB row gone,
   asset bytes alive) is invisible today. The function itself is not a
   black hole (`cleanup-assets.ts:146-169` returns the settled results);
   the call sites are.
4. The report's "tests red today" needs the NEVR-1067 M4 narrowing: the
   inspection surface does not exist, so the plays are pre-registered in
   the doc, red-when-broken at implementation time; no tests land with
   the doc.

## What this doc does and does not pin

- It pins the five laws and pre-registers their plays. It implements
  nothing: no app code, no schema change, no new dependency, no CI
  change, no test — the plays go red-when-broken at implementation time.
- It does not amend any sibling law doc, ADR, or the roadmap.
- A surface not named here — a new destructive route, a new disposal
  owner — still meets these laws: the laws bind the class of thing, not
  an enumerated list of routes. That is the pre-registration's point.

[lifecycle]: ./agent-view-lifecycle-contracts.md
