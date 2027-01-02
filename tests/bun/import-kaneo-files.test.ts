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
	sizeOf,
	sourceOf,
} from "../../apps/stellarc-api/src/import-kaneo-files";
import { FORMS } from "../helpers/file-forms";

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
	// An older one takes some texts for links that are none.
	for (const old of ["1.4.0", "1.4.3"])
		await expect(sourceOf(root, [], old)).rejects.toThrow("needs Bun 1.4.4");
	for (const version of ["1.4.4", "1.4.5", "1.5.0", "2.0.0"])
		expect((await sourceOf(root, [], version)).root).toBe(root);
});

/** One pixel. */
const PIXEL = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
	"base64",
);
/** The JPEG, with EXIF data that says how to turn it. */
const turned = (jpeg: Buffer, orientation: number) =>
	Buffer.concat([
		jpeg.subarray(0, 2),
		Buffer.from("ffe100224578696600004d4d002a00000008", "hex"),
		Buffer.from(`00010112000300000001000${orientation}000000000000`, "hex"),
		jpeg.subarray(2),
	]);

test("the size of a picture is what a browser makes of it", async () => {
	const wide = { width: 64, height: 32 };
	const from = () => new Bun.Image(PIXEL).resize(64, 32);
	const gif = Buffer.from(
		"474946383961400020000000002c00000000400020000002024401003b",
		"hex",
	);
	const png = await from().png().toBuffer();
	const jpeg = await from().jpeg().toBuffer();
	// With alpha or an animation, a WebP begins with its canvas: one less each way.
	const canvas = Buffer.from("VP8X\n\0\0\0\0\0\0\0\x3f\0\0\x1f\0\0", "latin1");
	const webp = await from().webp().toBuffer();
	const extended = Buffer.concat([
		webp.subarray(0, 12),
		canvas,
		webp.subarray(12),
	]);
	extended.writeUInt32LE(extended.length - 8, 4);
	for (const [what, bytes] of Object.entries({
		gif,
		png,
		jpeg,
		webp,
		lossless: await from().webp({ lossless: true }).toBuffer(),
		extended,
		"jpeg, upside down": turned(jpeg, 3),
	}))
		expect(await sizeOf(bytes), what).toEqual(wide);
	for (const orientation of [5, 6, 7, 8])
		expect(await sizeOf(turned(jpeg, orientation))).toEqual({
			width: 32,
			height: 64,
		});

	// A header that is cut off, at any byte, has the size or none.
	for (const whole of [gif, png, turned(jpeg, 6), webp, extended])
		for (let length = 0; length < whole.length; length++)
			expect([
				undefined,
				{ width: 64, height: 32 },
				...(whole[0] === 0xff ? [{ width: 32, height: 64 }] : []),
			]).toContainEqual(await sizeOf(whole.subarray(0, length)));
	// One that lies.
	for (const [width, height] of [
		[0, 32],
		[0xffffffff, 32],
		[0x7fffffff, 0x7fffffff],
	] as const) {
		const lie = Buffer.from(png);
		lie.writeUInt32BE(width, 16);
		lie.writeUInt32BE(height, 20);
		expect(await sizeOf(lie), `${width}x${height}`).toBeUndefined();
	}
	for (const none of [
		"",
		"text",
		"/etc/hostname",
		"%PDF-1.7",
		'<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"/>',
		// Of a kind that Bun has no codec for everywhere.
		"\0\0\0\x1cftypavif\0\0\0\0avifmif1miaf",
	])
		expect(await sizeOf(Buffer.from(none, "latin1")), none).toBeUndefined();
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
		'<a href="LINK">a file</a>',
		'<img\n\tsrc="LINK"\n\talt="shot\n.png"> and\n> <img alt="a"\n> src="LINK">',
		"_LINK_",
		"__LINK__ and ~~LINK~~ and ***LINK***",
		"# LINK\n\n- LINK\n  1. LINK\n\n> LINK",
		"| a | b |\n|---|---|\n| LINK | ![](LINK) |",
		"[a](<LINK>) [b][c]\n\n[c]: LINK",
		"<p>LINK</p>\n<ul><li>LINK<br>LINK</li></ul>",
		// As it is written, without the quote after the size.
		'\n<kaneo-attachment url="LINK" filename="a b.pdf" mime-type="application/pdf" size="12 />\n',
		'<kaneo-attachment data-type="attachment-card" data-url="LINK" url="LINK"></kaneo-attachment>',
		'<kaneo-attachment url="LINK" filename="a &amp; *b*.pdf" mime-type="x" size="12 />',
		'<kaneo-embed url="LINK" mode="link" />',
		"![x](LINK?download=1) ![y](LINK#top)",
		// And those that the web app has to show.
		...FORMS.map((form) => form.text),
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
	// With the size behind it, unless there is something already.
	for (const [link, led] of [
		["/api/asset/a", "/new/a#64x32"],
		["/api/asset/a#top", "/new/a#top"],
		["/api/asset/a?download=1", "/new/a?download=1"],
	])
		expect(relinked(`![x](${link}).`, [], (id) => `/new/${id}#64x32`)).toBe(
			`![x](${led}).`,
		);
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
	// What is no link to a file is not even looked at.
	for (const text of [
		"https://kaneo.example/api/assets/abc123",
		"https://kaneo.example/board/1",
		"/api/asset/",
		"",
	])
		expect(relink(text)).toEqual({ now: text, seen: [] });
});

/** Each text as it is, as it has to be afterwards, and what the report hears. */
const cases = (all: (readonly [string, string, ...string[]])[]) => {
	for (const [text, after, ...heard] of all) {
		const { now, seen } = relink(text);
		expect(now).toBe(after);
		expect(seen, text).toEqual(heard);
	}
};
const same = (text: string, ...heard: string[]) =>
	[text, text, ...(heard.length ? heard : ["abc123 false"])] as const;
const ABC = `${FULL}abc123`;

test("an address is changed only where a link can be", () => {
	cases([
		// It belongs to other.example, query and all: its brackets are balanced.
		same(`[reference](https://other.example/search?q=(v1)](${ABC}))`),
		same(`<img src="https://other.example/](${ABC}" alt="x">`),
		same(`<img src='https://other.example/](${ABC}'>`),
		same(`<https://other.example/](${ABC}>`),
		same(`https://other.example/](${ABC}`),
		same(`[a [b](https://other.example/](${ABC})) c](https://other.example)`),
		same(`https://other.example/*x*${"/api/asset/abc123"}`),
		// Code.
		same("`/api/asset/abc123`"),
		same(`Ask for \`\` a \` ${ABC} \`\`.`),
		same("```\n/api/asset/abc123\n```"),
		same(
			`~~~sh\ncurl ${ABC}\n\n![x](${ABC})\n`,
			"abc123 false",
			"abc123 false",
		),
		same(`- a\n\n  \`\`\`\n  ${ABC}\n  \`\`\``),
		same(`a\n\n    ${ABC}\n`),
		same(`<code>${ABC}</code>`),
		same(`<pre>\n\n![x](${ABC})\n\n</pre>`),
		same(`\`<img src="${ABC}">\``),
		same(`<kaneo-attachment url="\`" size="12 /><img src="${ABC}">\``),
		// Code in code ends nothing, and begins nothing.
		[`\`<code>\` ${ABC}`, "`<code>` /new/abc123", "abc123 true"],
		same(`<code>\`</code>\` ${ABC}</code>`),
		// A text that only names it.
		[
			`<img src="${ABC}" alt="${ABC}">`,
			`<img src="/new/abc123" alt="${ABC}">`,
			"abc123 true",
			"abc123 false",
		],
		same(`<img alt=' src="${ABC}"' src="https://other.example/">`),
		same(`<kaneo-mention id="u1" label="/api/asset/abc123">T</kaneo-mention>`),
		[
			`<kaneo-attachment url="${ABC}" filename="/api/asset/abc123" size="12 />`,
			`<kaneo-attachment url="/new/abc123" filename="/api/asset/abc123" size="12 />`,
			"abc123 true",
			"abc123 false",
		],
		same(`<!-- ${ABC} -->`),
		same(`[${ABC}](https://other.example/)`),
		same(`[${ABC}.](${ABC}.)`, "abc123 false", "abc123 false"),
		same(`<${ABC}">`),
		same(`<a href="https://other.example/">${ABC}</a>`),
		same(
			`![${ABC}](https://other.example/a.png "${ABC}")`,
			"abc123 false",
			"abc123 false",
		),
		// Nothing leads there.
		same(`[c]: ${ABC}`),
		same(`<img src="${ABC}"`),
		same(`{"url":"${ABC}"}`),
		same(`foo${ABC}`),
		same(`${ABC}[.png](https://other.example/)`),
		same(`${ABC}<b>.png</b>`),
		// Written in another way than it reads.
		same(`[a](${FULL}abc\\-1)`, "abc false"),
		same(`[a](${FULL}abc&#45;1)`, "abc false"),
		same(`see ${FULL}abc\\-1 there`, "abc false"),
	]);
});

test("a text with a comment, with raw text, or with an address in the label of a reference, stays as it is", () => {
	const old = "![old screenshot](/api/asset/abc123)";
	const label = "[See /api/asset/abc123 here]";
	const [once, twice] = [["abc123 false"], ["abc123 false", "abc123 false"]];
	cases([
		same(`<!-- Temporarily disabled\n\n${old}\n\n-->`, ...once),
		// Also what is around it, and one that is not closed.
		same(`${old} <!-- x --> ${ABC}`, ...twice),
		same(`${old}\n\n<!-- x`, ...once),
		same(`<!-- x --> ${FULL}gone_`, "gone_ false"),
		same(`${label}\n\n${label}: https://other.example/manual`, ...twice),
		same(`[x][a\\] ${ABC}\n\\[b]\n\n> [a\\] ${ABC}\n> \\[b]: /x`, ...twice),
		// Raw text, where only its own tag ends it, whatever else is closed in it.
		same(
			`<textarea></code><img src="/api/asset/abc123"></textarea>`,
			"abc123 false",
		),
		same(`<SCRIPT>\n</pre> ${old}\n\n</SCRIPT> ${ABC}`, ...twice),
		same(`${old}\n<style media="x"></code>${ABC}</style>`, ...twice),
		// No comment, and nothing that is shown.
		same(`<?x ${ABC} ?>`, ...once),
		// Any other reference is a link like all.
		[
			`[manual][1] ${old}\n\n[1]: ${ABC}\n[2]: /x`,
			"[manual][1] ![old screenshot](/new/abc123)\n\n[1]: /new/abc123\n[2]: /x",
			"abc123 true",
			"abc123 true",
		],
	]);
});

test("an underscore is a part of an id, or it is not", () => {
	cases([
		[`_${ABC}_`, "_/new/abc123_", "abc123 true"],
		["__/api/asset/abc123__", "__/new/abc123__", "abc123 true"],
		// These really end in one.
		[`see ${ABC}_ there`, "see /new/abc123_ there", "abc123_ true"],
		[`![a](${ABC}_)`, "![a](/new/abc123_)", "abc123_ true"],
		[`<img src="${ABC}__">`, '<img src="/new/abc123__">', "abc123__ true"],
		[`**${ABC}_**`, "**/new/abc123_**", "abc123_ true"],
		[`_see ![](${FULL}_a_b_)_`, "_see ![](/new/_a_b_)_", "_a_b_ true"],
	]);
});

test("nothing but the address changes, whatever is around it", () => {
	const around =
		"\r\n# T  \r\n\r\n* a\r\n+ b\t\r\n\r\n&amp; \\_ \u00a0😀\ud83d <B>x</B>\0\r\n***\r\n1) x\r\n\r\n\r\n";
	expect(relink(`${around}![x]( ${ABC}  "t" )${around}`).now).toBe(
		`${around}![x]( /new/abc123  "t" )${around}`,
	);
});

test("a long text is no work", () => {
	const text = `${"a".repeat(3_000_000)}/api/asset/abc123 ${"/api/asset/".repeat(100_000)}`;
	const start = performance.now();
	expect(relink(text).now).toBe(text);
	for (const part of [
		"[",
		"![](",
		"<img src='",
		"_a",
		"`",
		'<a b="',
		"<kaneo-attachment ",
		"(((",
		"> ",
		"</a>",
	])
		relink(`${part.repeat(200_000 / part.length)} ${ABC}`);
	expect(performance.now() - start).toBeLessThan(3_000);
});
