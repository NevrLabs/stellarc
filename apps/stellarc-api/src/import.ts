import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import postgres, { type Options } from "postgres";
import { importKaneo, printed, readMap, said } from "./import-kaneo";
import { sourceOf } from "./import-kaneo-files";

const USAGE =
	"Usage: bun apps/stellarc-api/src/import.ts kaneo --map <file> [--files <directory> --kaneo-url <address>] [--org <id or slug>] [--dry-run]\n" +
	"The directory holds Kaneo's files, each at its object_key. The address is the one that Kaneo's links begin with: give it again for each other one it has had. Without the two the files stay in Kaneo, and the report names them.\n" +
	"A run is all or nothing. Running again replaces what the last one brought, until somebody works in one of the orgs: from then on it is refused, and --org imports another one alone.";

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
			files: { type: "string" },
			"kaneo-url": { type: "string", multiple: true },
			"dry-run": { type: "boolean", default: false },
		},
		allowPositionals: true,
	});
	const urls = values["kaneo-url"];
	if (
		positionals.join() !== "kaneo" ||
		!values.map ||
		(values.files === undefined) !== (urls === undefined)
	)
		throw new Error(USAGE);
	const dryRun = values["dry-run"];
	const map = readMap(await readFile(values.map, "utf8"), dryRun);
	const files =
		values.files !== undefined && urls
			? await sourceOf(values.files, urls)
			: undefined;
	const source = connect("KANEO_DATABASE_URL", {});
	const target = connect("DATABASE_URL", {
		connection: { search_path: process.env.STELLARC_DB_SCHEMA ?? "stellarc" },
	});
	try {
		for (const [name, sql] of Object.entries({
			KANEO_DATABASE_URL: source,
			DATABASE_URL: target,
		}))
			await sql`SELECT 1`.catch(({ code }) => {
				throw new Error(`${name}: no connection (${code})`);
			});
		const [{ ready }] =
			await target`SELECT to_regclass('file') IS NOT NULL AS ready`;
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
			files,
		});
		process.stdout.write(`${printed(report)}\n`);
		const failed = report.orgs.some(({ error }) => error);
		if (failed || (values.org !== undefined && report.missing.length))
			process.exitCode = 1;
	} catch (error) {
		throw new Error(said(error));
	} finally {
		await Promise.all([source.end(), target.end()]);
	}
}

if (import.meta.main)
	await main().catch((error) => {
		process.stderr.write(`error: ${error.message}\n`);
		process.exitCode = 1;
	});
