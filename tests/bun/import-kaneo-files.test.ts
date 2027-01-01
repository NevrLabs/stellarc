import { afterAll, beforeAll, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
	mkdir,
	mkdtemp,
	realpath,
	rm,
	symlink,
	truncate,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	bytesOf,
	MAX_BYTES,
	relinked,
	sourceOf,
} from "../../apps/stellarc-api/src/import-kaneo-files";

/** What the import of Kaneo's files makes of a directory and of a text. How it
 * goes with a database is in import-kaneo.test.ts. */

let dir: string;
let root: string;
beforeAll(async () => {
	dir = await realpath(await mkdtemp(join(tmpdir(), "kaneo-files-")));
	root = join(dir, "files");
	await mkdir(join(root, "org/a/deep"), { recursive: true });
	await mkdir(join(root, "org/b"));
	await writeFile(join(root, "org/a/one.png"), "one");
	await writeFile(join(root, "org/a/empty.png"), "");
	await writeFile(join(root, "org/b/theirs.png"), "theirs");
	await writeFile(join(dir, "outside.png"), "outside");
	// A neighbour whose name begins like the directory's.
	await mkdir(join(dir, "files-too"));
	await writeFile(join(dir, "files-too/x.png"), "x");
	await symlink(join(dir, "outside.png"), join(root, "org/a/link.png"));
	await symlink("../../../files-too", join(root, "org/a/dir"));
	await symlink("one.png", join(root, "org/a/same.png"));
	await symlink("nowhere", join(root, "org/a/broken.png"));
	execFileSync("mkfifo", [join(root, "org/a/pipe.png")]);
	for (const [name, size] of [
		["most.bin", MAX_BYTES],
		["more.bin", MAX_BYTES + 1],
	] as const) {
		await writeFile(join(root, name), "");
		await truncate(join(root, name), size);
	}
});
afterAll(() => rm(dir, { recursive: true }));

test("a key leads to its own file below the directory, or to none", async () => {
	expect(String(await bytesOf(root, "org/a/one.png", 3))).toBe("one");
	expect(String(await bytesOf(root, "org/a/same.png", 3))).toBe("one");
	const outside = "its object_key leads out of the directory";
	for (const [key, size] of [
		["../outside.png", 7],
		["org/a/../../../outside.png", 7],
		["../files-too/x.png", 1],
		[join(dir, "outside.png"), 7],
		["/etc/hostname", 1],
		// By a link, to a file and through a directory.
		["org/a/link.png", 7],
		["org/a/dir/x.png", 1],
		// It stays inside, and would give out what is another organization's.
		["org/a/../b/theirs.png", 6],
		["org/a/./one.png", 3],
		["org//a/one.png", 3],
		["", 0],
	] as const)
		expect(await bytesOf(root, key, size), key).toBe(outside);
});

test("a file that is missing or not as Kaneo says is none, and the run goes on", async () => {
	const gone = "is not in the directory";
	for (const [key, size, why] of [
		["org/a/none.png", 3, gone],
		["org/a/one.png/below", 3, gone],
		["org/a/broken.png", 3, gone],
		["org/a/empty.png", 0, "is empty"],
		["org/a/empty.png", 3, "is empty"],
		["org/a/one.png", 4, "has another size than Kaneo says"],
		["more.bin", MAX_BYTES + 1, "has more than 10 MB"],
		["org/a/deep", 3, "is no file in the directory"],
		["org/a/pipe.png", 3, "is no file in the directory"],
		[`org/${"x".repeat(300)}`, 3, "cannot be read (ENAMETOOLONG)"],
	] as const)
		expect(await bytesOf(root, key, size), key).toBe(why);
	expect((await bytesOf(root, "most.bin", MAX_BYTES)).length).toBe(MAX_BYTES);
});

test("the operator names a directory and where this Kaneo is", async () => {
	await symlink(root, join(dir, "by-link"));
	expect(
		await sourceOf(join(dir, "by-link"), [
			"https://Kaneo.example/",
			"https://kaneo.example:443/api",
			"http://old.example:8080/kaneo/api/",
		]),
	).toEqual({
		root,
		addresses: [
			"https://kaneo.example/",
			"https://kaneo.example/",
			"http://old.example:8080/kaneo",
		],
	});
	for (const url of [
		"",
		"kaneo.example",
		"ftp://kaneo.example",
		"https://me:pw@kaneo.example",
		"https://kaneo.example?x",
	])
		await expect(sourceOf(root, [url])).rejects.toThrow("--kaneo-url is not");
	for (const none of ["", join(dir, "none"), join(dir, "outside.png")])
		await expect(sourceOf(none, [])).rejects.toThrow(
			"--files is not a directory",
		);
});

const FULL = "https://kaneo.example/api/asset/";
/** The link that is in `text`, led to the new place or not. */
const relink = (text: string, addresses = ["https://kaneo.example/"]) => {
	const seen: string[] = [];
	const now = relinked(text, addresses, (id, ours) => {
		seen.push(`${id} ${ours}`);
		return id === "gone" ? undefined : `/new/${id}`;
	});
	return { now, seen };
};

test("a link to this Kaneo leads to the new place, in every form that its editor writes", () => {
	for (const text of [
		"![a picture](LINK)",
		"![image](LINK 'with a title')",
		"[a file.pdf](LINK)",
		"[LINK](LINK)",
		"[![a](LINK)](LINK)",
		"<LINK>",
		"LINK",
		"Look at LINK, or at (LINK). Or LINK?",
		"**LINK**",
		"| a | ![](LINK)| LINK |",
		"a hard break after LINK\\\nhere",
		'<img src="LINK" alt="a &quot;b&quot;" title="c.png" width="320">',
		"<img alt='x' src='LINK'>",
		'<a href="LINK">LINK</a>',
		// As it is written, without the quote after the size.
		'\n<kaneo-attachment url="LINK" filename="a b.pdf" mime-type="application/pdf" size="12 />\n',
		'<kaneo-attachment data-type="attachment-card" data-url="LINK" url="LINK"></kaneo-attachment>',
		'<kaneo-embed url="LINK" mode="link" />',
		"![x](LINK?download=1) ![y](LINK#top)",
	]) {
		for (const link of [
			`${FULL}abc123`,
			"/api/asset/abc123",
			"HTTPS://Kaneo.Example:443/api/asset/abc123",
		]) {
			const { now, seen } = relink(text.replaceAll("LINK", link));
			expect(now).toBe(text.replaceAll("LINK", "/new/abc123"));
			expect(seen).toHaveLength(text.split("LINK").length - 1);
		}
		// One that did not come over, and whoever reads the report hears of it.
		const old = text.replaceAll("LINK", `${FULL}gone`);
		expect(relink(old).now).toBe(old);
		expect(relink(old).seen).toContain("gone true");
	}
	// Under each of its addresses.
	expect(
		relink("http://old.example/kaneo/api/asset/a", [
			"https://kaneo.example/",
			"http://old.example/kaneo",
		]).now,
	).toBe("/new/a");
});

test("a link to somewhere else is not touched, however much it looks alike", () => {
	for (const link of [
		"https://other.example/api/asset/abc123",
		"https://kaneo.example.evil.example/api/asset/abc123",
		"https://evil.example/kaneo.example/api/asset/abc123",
		"https://kaneo.example@evil.example/api/asset/abc123",
		"https://me@kaneo.example/api/asset/abc123",
		"https://evil.example/?to=https://kaneo.example/api/asset/abc123",
		"https://evil.example/#https://kaneo.example/api/asset/abc123",
		"https://evil.example/(x)/api/asset/abc123",
		"https://evil.example/'/api/asset/abc123",
		"https://evil.example/*/api/asset/abc123",
		"https://evil.example\\@kaneo.example/api/asset/abc123",
		"http://kaneo.example/api/asset/abc123",
		"https://kaneo.example:8443/api/asset/abc123",
		"https://kaneo.example/other/api/asset/abc123",
		"//kaneo.example/api/asset/abc123",
		"//evil.example/api/asset/abc123",
		"docs/api/asset/abc123",
		"../api/asset/abc123",
		"/v2/api/asset/abc123",
		`${FULL}abc123/more`,
		`${FULL}abc123.png`,
		`${FULL}abc123%20`,
		`${FULL}abc123&x`,
	])
		for (const text of [
			link,
			`![a](${link})`,
			`[${link}](${link})`,
			`<img src="${link}">`,
		]) {
			const { now, seen } = relink(text);
			expect(now).toBe(text);
			expect(new Set(seen)).toEqual(new Set(["abc123 false"]));
		}
	// What ends a link in Markdown can be in the middle of another one.
	const inner = `https://other.example/](${FULL}abc123`;
	for (const text of [
		`<img src="${inner}" alt="x">`,
		`<img src='${inner}'>`,
		`<kaneo-attachment url="${inner}" filename="x" />`,
		`[a](${inner}))`,
		`[a b](${inner}))`,
	])
		expect(relink(text).now).toBe(text);
	// What is no link to a file is not even looked at.
	for (const text of [
		"https://kaneo.example/api/assets/abc123",
		"https://kaneo.example/board/1",
		"/api/asset/",
		"",
	])
		expect(relink(text)).toEqual({ now: text, seen: [] });
});

test("a long text is no work", () => {
	const text = `${"a".repeat(3_000_000)}/api/asset/abc123 ${"/api/asset/".repeat(100_000)}`;
	const start = performance.now();
	expect(relink(text).now).toBe(text);
	expect(performance.now() - start).toBeLessThan(3_000);
});
