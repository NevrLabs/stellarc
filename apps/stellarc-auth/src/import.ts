import { open } from "node:fs/promises";
import { parseArgs } from "node:util";
import { openDatabase, transaction } from "./db";
import { importFile, MAX_BYTES, type Reply, refusal } from "./imports";
import { assertMigrated } from "./migrations";
import { assertNoStrangers } from "./rights";

/** The file's bytes, or why not. All of it is asked of what was opened. */
async function bytesOf(path: string) {
	const file = await open(path, "r");
	try {
		const { mode, size } = await file.stat();
		// It holds the hashes of people's passwords.
		if (mode & 0o077) return "file_readable_by_others";
		if (size > MAX_BYTES) return "file_too_large";
		// A pipe or /dev/stdin says 0: what was read is counted too.
		const bytes = await file.readFile();
		return bytes.length > MAX_BYTES ? "file_too_large" : bytes;
	} finally {
		await file.close();
	}
}

/** The owner's command: `bun src/import.ts <file> --by <email> [--apply]`. */
async function main(): Promise<Reply> {
	const { values, positionals } = parseArgs({
		options: { by: { type: "string" }, apply: { type: "boolean" } },
		allowPositionals: true,
	});
	const [path] = positionals;
	const { by, apply = false } = values;
	if (!path || positionals.length > 1 || !by)
		throw new Error("Usage: bun src/import.ts <file> --by <email> [--apply]");
	const name = "STELLARC_AUTH_OWNER_DATABASE_URL";
	const url = process.env[name];
	if (!url) throw new Error(`${name} required`);
	const bytes = await bytesOf(path);
	if (typeof bytes === "string")
		return refusal(null, apply, [{ error: bytes }]);
	const { sql, close } = await openDatabase(url, {
		maxConnections: 1,
		connectTimeout: "30 seconds",
		startupParameters: {
			// Whoever waits here holds up a running issuer meanwhile.
			lock_timeout: "2000",
			idle_in_transaction_session_timeout: "30000",
		},
	});
	try {
		// As at a start: first what somebody else left there, then every step.
		await transaction(sql, assertNoStrangers(sql, true));
		await assertMigrated(sql);
		return await importFile(sql, bytes, { by, apply });
	} catch (error) {
		// PostgreSQL's own words can have a person's address or hash in them.
		const code = (error as { code?: unknown } | null)?.code;
		throw typeof code === "string"
			? new Error(`Nothing was imported: database error ${code}`)
			: error;
	} finally {
		await close();
	}
}

if (import.meta.main) {
	const reply = await main();
	console.log(JSON.stringify(reply, null, 2));
	process.exitCode = reply.errors.length ? 1 : 0;
}
