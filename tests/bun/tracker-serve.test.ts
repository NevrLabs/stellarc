import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { disposablePostgres } from "../helpers/postgres";

/**
 * The server as it is deployed (deploy/TRACKER.md): its own process, a real
 * database, and a built web app in WEB_DIR. The app here is made of a few files;
 * apps/web/e2e/real.spec.ts has the real one, in a browser.
 */

const INLINE = 'document.title = "a < b";';
const page = (name: string) =>
	`<!DOCTYPE html><title>${name}</title><script type="module" src="/assets/app-1a2b.js"></script><script data-x="">${INLINE}</script>`;
const FILES = {
	"web/index.html": page("start"),
	"web/resources/index.html": page("resources"),
	"web/assets/app-1a2b.js": "export {};",
	"web/assets/x.html": page("x"),
	"web/robots.txt": "User-agent: *",
	// Never served: the server answers there itself.
	"web/health": "a file",
	...Object.fromEntries(
		["api", "auth", "orgs", "v1"].map((name) => [
			`web/${name}/index.html`,
			page(name),
		]),
	),
	"secret.txt": "secret",
};

const root = mkdtempSync(join(tmpdir(), "tracker-serve-"));
let db: Awaited<ReturnType<typeof disposablePostgres>>;
let server: Bun.Subprocess;
let port: number;

const start = (env: Record<string, string>) =>
	Bun.spawn([process.execPath, "apps/stellarc-api/src/main.ts"], {
		cwd: join(import.meta.dir, "../.."),
		env: {
			...process.env,
			STELLARC_KANEO: "off",
			PORT: String(port),
			DATABASE_URL: `postgresql://stellarc_owner@localhost/postgres?host=${encodeURIComponent(db.sql.options.host[0])}`,
			...env,
		},
		stdout: "ignore",
		stderr: "pipe",
	});
const get = (path: string, accept = "text/html", method = "GET") =>
	fetch(`http://localhost:${port}${path}`, { method, headers: { accept } });
const health = () =>
	get("/health").then(
		(r) => r.status,
		() => 0,
	);

beforeAll(async () => {
	for (const [name, text] of Object.entries(FILES)) {
		mkdirSync(dirname(join(root, name)), { recursive: true });
		writeFileSync(join(root, name), text);
	}
	symlinkSync(join(root, "secret.txt"), join(root, "web/link.txt"));
	db = await disposablePostgres();
	const probe = Bun.serve({ port: 0, fetch: () => new Response() });
	port = probe.port as number;
	probe.stop(true);
	server = start({ WEB_DIR: join(root, "web") });
	while ((await health()) !== 200) {
		expect(server.exitCode).toBeNull();
		await Bun.sleep(50);
	}
}, 30_000);
afterAll(async () => {
	server?.kill("SIGKILL");
	await server?.exited;
	await db?.close();
	rmSync(root, { recursive: true, force: true });
});

test("a page is its own file, or else the start page, and is never kept", async () => {
	for (const [path, name] of [
		["/", "start"],
		["/?org=acme", "start"],
		["/resources", "resources"],
		["/resources/", "resources"],
		["/nowhere/at/all", "start"],
		// Not kept for long, though it is beside files that are.
		["/assets/x.html", "x"],
		// A name that only begins like one of the server's.
		["/orgsandmore", "start"],
	]) {
		const answer = await get(path);
		expect(answer.status).toBe(200);
		expect(answer.headers.get("content-type")).toStartWith("text/html");
		expect(answer.headers.get("cache-control")).toBe("no-cache");
		expect(answer.headers.get("x-content-type-options")).toBe("nosniff");
		expect(await answer.text()).toBe(page(name));
	}
});

test("a page runs only the app's own scripts and can't be framed", async () => {
	const policy = Object.fromEntries(
		((await get("/")).headers.get("content-security-policy") ?? "")
			.split("; ")
			.map((rule) => [rule.split(" ")[0], rule]),
	);
	const hash = createHash("sha256").update(INLINE).digest("base64");
	expect(policy["script-src"]).toBe(`script-src 'self' 'sha256-${hash}'`);
	expect(policy["default-src"]).toBe("default-src 'none'");
	// What `default-src` does not cover.
	for (const rule of ["frame-ancestors", "base-uri", "form-action"])
		expect(policy[rule]).toBe(`${rule} 'none'`);
});

test("a file is served as what it is, and kept for long only if its name is a hash", async () => {
	const script = await get("/assets/app-1a2b.js", "*/*");
	expect(await script.text()).toBe("export {};");
	expect(script.headers.get("content-type")).toStartWith("text/javascript");
	expect(script.headers.get("cache-control")).toBe(
		"public, max-age=31536000, immutable",
	);
	const robots = await get("/robots.txt", "*/*");
	expect(await robots.text()).toBe("User-agent: *");
	expect(robots.headers.get("cache-control")).toBe("no-cache");
	const head = await get("/assets/app-1a2b.js", "*/*", "HEAD");
	expect([head.status, await head.text()]).toEqual([200, ""]);
});

test("no other server learns from a file where it was shown", async () => {
	for (const path of ["/", "/assets/app-1a2b.js", "/nowhere/at/all"])
		expect([path, (await get(path)).headers.get("referrer-policy")]).toEqual([
			path,
			"no-referrer",
		]);
});

test("a script that is gone is not answered with a page", async () => {
	const gone = await get("/assets/app-old.js", "*/*");
	expect(gone.status).toBe(404);
	expect(gone.headers.get("content-type") ?? "").not.toContain("html");
});

test("what the server answers is never a file or a page", async () => {
	for (const path of [
		...["/api", "/api/", "/api/index.html", "/api/auth/session"],
		...["/auth", "/auth/", "/auth/index.html", "/auth/session"],
		...["/orgs", "/orgs/", "/orgs/index.html", "/orgs/acme/v1/boards"],
		...["/v1", "/v1/", "/v1/index.html", "/v1/node/x"],
		...["/health", "/health/"],
	]) {
		const answer = await get(path);
		const text = await answer.text();
		expect([path, /<title>|a file/.test(text)]).toEqual([path, false]);
		expect(answer.status === 200).toBe(path.startsWith("/health"));
	}
	for (const method of ["POST", "PUT", "DELETE"])
		expect((await get("/", "text/html", method)).status).toBe(404);
});

test("no address leads out of WEB_DIR", async () => {
	// By hand: `fetch` would resolve the dots before sending.
	const raw = (path: string) =>
		new Promise<string>((resolve, reject) => {
			let text = "";
			const socket = connect(port, "localhost", () =>
				socket.write(
					`GET ${path} HTTP/1.1\r\nHost: localhost\r\nAccept: */*\r\nConnection: close\r\n\r\n`,
				),
			);
			socket.on("data", (data) => {
				text += data;
			});
			socket.on("end", () => resolve(text));
			socket.on("error", reject);
		});
	expect(await raw("/robots.txt")).toContain("User-agent");
	for (const path of [
		"/../secret.txt",
		"/assets/../../secret.txt",
		"/%2e%2e/secret.txt",
		"/..%2fsecret.txt",
		"/assets/..%2f..%2fsecret.txt",
		"/..\\secret.txt",
		"/..%5csecret.txt",
		"//../secret.txt",
		`/${root}/secret.txt`,
		"/link.txt",
	]) {
		const answer = await raw(path);
		expect([path, answer.slice(0, 12)]).toEqual([path, "HTTP/1.1 404"]);
	}
});

test("the server doesn't start on a WEB_DIR without the app", async () => {
	for (const dir of ["web/assets", "missing"]) {
		const child = start({ WEB_DIR: join(root, dir) });
		expect(await child.exited).toBe(1);
		expect(await new Response(child.stderr as ReadableStream).text()).toContain(
			"WEB_DIR",
		);
	}
});

test("without WEB_DIR there is no page", async () => {
	const own = port;
	const probe = Bun.serve({ port: 0, fetch: () => new Response() });
	port = probe.port as number;
	probe.stop(true);
	const child = start({});
	try {
		while ((await health()) !== 200) await Bun.sleep(50);
		expect((await get("/")).status).toBe(404);
	} finally {
		child.kill("SIGKILL");
		await child.exited;
		port = own;
	}
});

test("/health says when the database doesn't answer, and when it does again", async () => {
	// Stopped, not ended: its connections stay open and nothing comes back.
	const pids = (
		await db.sql`SELECT pid FROM pg_stat_activity WHERE backend_type = 'client backend'`
	).map(({ pid }) => pid as number);
	const [postmaster] = readFileSync(
		join(db.sql.options.host[0], "data/postmaster.pid"),
		"utf8",
	).split("\n");
	const all = [Number(postmaster), ...pids];
	for (const pid of all) process.kill(pid, "SIGSTOP");
	try {
		const asked = Date.now();
		expect(await health()).toBe(503);
		expect(Date.now() - asked).toBeLessThan(4_000);
	} finally {
		for (const pid of all) process.kill(pid, "SIGCONT");
	}
	while ((await health()) !== 200) await Bun.sleep(50);
}, 20_000);
