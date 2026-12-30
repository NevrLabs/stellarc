import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import postgres, { type Options } from "postgres";
import { importKaneo, printed, readMap } from "./import-kaneo";

const USAGE =
	"Usage: bun apps/stellarc-api/src/import.ts kaneo --map <file> [--org <id or slug>] [--dry-run]";

/** By a variable's name, so that no password is in the process list or in an
 * error. A socket's directory is in `?host=`, as for the server (`main.ts`). */
function connect(name: string, options: Options<Record<string, never>>) {
	const value = process.env[name];
	if (!value) throw new Error(`${name} required`);
	if (!URL.canParse(value)) throw new Error(`${name} is not a PostgreSQL URL`);
	const url = new URL(value);
	const socket = url.searchParams.get("host");
	if (socket?.startsWith("/")) {
		url.searchParams.delete("host");
		options.path = `${socket}/.s.PGSQL.${url.port || 5432}`;
	}
	return postgres(url.toString(), { ...options, max: 1, onnotice: () => {} });
}

/** The operator's command. `KANEO_DATABASE_URL` is only read. */
async function main() {
	const { values, positionals } = parseArgs({
		options: {
			map: { type: "string" },
			org: { type: "string" },
			"dry-run": { type: "boolean", default: false },
		},
		allowPositionals: true,
	});
	if (positionals.join() !== "kaneo" || !values.map) throw new Error(USAGE);
	const dryRun = values["dry-run"];
	const map = readMap(await readFile(values.map, "utf8"), dryRun);
	const source = connect("KANEO_DATABASE_URL", {});
	const target = connect("DATABASE_URL", {
		connection: { search_path: process.env.STELLARC_DB_SCHEMA ?? "stellarc" },
	});
	try {
		const [{ ready }] =
			await target`SELECT to_regclass('identity_import') IS NOT NULL AND EXISTS (
				SELECT FROM pg_constraint WHERE conrelid = to_regclass('ticket_relation')
					AND pg_get_constraintdef(oid) LIKE '%parent_of%') AS ready`;
		if (!ready)
			throw new Error(
				"DATABASE_URL has not all of Stellarc's tables: start the server once",
			);
		const report = await importKaneo({
			source,
			target,
			map,
			org: values.org,
			dryRun,
		});
		process.stdout.write(`${printed(report)}\n`);
		const failed = report.orgs.some(({ error }) => error);
		if (failed || (values.org && report.missing.length)) process.exitCode = 1;
	} finally {
		await Promise.all([source.end(), target.end()]);
	}
}

if (import.meta.main)
	await main().catch((error) => {
		process.stderr.write(`error: ${error.message}\n`);
		process.exitCode = 1;
	});
