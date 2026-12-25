import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import postgres from "postgres";

const live = new Set<string>();
function reap(data: string, bin: string) {
	try {
		execFileSync(join(bin, "pg_ctl"), ["-D", data, "stop", "-m", "immediate"], {
			stdio: "ignore",
		});
	} catch {}
}
// A test that times out never reaches close(); reap every cluster this process started, on any exit.
process.on("exit", () => {
	for (const d of live)
		reap(d, process.env.PG_BIN ?? "/usr/lib/postgresql/15/bin");
});

export async function disposablePostgres() {
	const root = await mkdtemp(join(tmpdir(), "stellarc-test-"));
	const data = join(root, "data");
	const bin = process.env.PG_BIN ?? "/usr/lib/postgresql/15/bin";
	execFileSync(
		join(bin, "initdb"),
		[
			"-D",
			data,
			"-A",
			"trust",
			"--no-locale",
			// Disposable fixtures need runtime durability, not an fsync of initdb's seed files.
			"--no-sync",
			"-U",
			"stellarc_owner",
		],
		{ stdio: "pipe" },
	);
	execFileSync(
		join(bin, "pg_ctl"),
		[
			"-D",
			data,
			"-l",
			join(root, "postgres.log"),
			"-o",
			`-k ${root} -h ''`,
			"-w",
			"start",
		],
		{ stdio: "pipe" },
	);
	live.add(data);
	const sql = postgres({
		host: root,
		username: "stellarc_owner",
		database: "postgres",
		max: 8,
		onnotice: () => {},
	});
	return {
		sql,
		async close() {
			live.delete(data);
			await sql.end();
			execFileSync(
				join(bin, "pg_ctl"),
				["-D", data, "-m", "immediate", "-w", "stop"],
				{ stdio: "pipe" },
			);
			await rm(root, { recursive: true });
		},
	};
}

type Sql = Awaited<ReturnType<typeof disposablePostgres>>["sql"];

/**
 * Waits for work that goes on after an answer: until the server under test runs
 * no query, and neither started one nor changed `also` for five looks in a row.
 * Counting rows is not enough: a slow query changes none until it ends.
 */
export async function quiet(sql: Sql, also: () => unknown = () => "") {
	const look = async () => {
		const [now] =
			await sql`SELECT count(*) FILTER (WHERE state <> 'idle')::int AS busy,
				max(query_start)::text AS last
			FROM pg_stat_activity
			WHERE backend_type = 'client backend' AND application_name <> 'postgres.js'`;
		return { busy: now?.busy > 0, seen: `${now?.last} ${also()}` };
	};
	let before = await look();
	for (let same = 0; same < 4; ) {
		await Bun.sleep(25);
		const after = await look();
		same = !after.busy && after.seen === before.seen ? same + 1 : 0;
		before = after;
	}
}
