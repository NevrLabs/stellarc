import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { join, sep } from "node:path";

/** Kaneo's files, as whoever runs the import has laid them out, and the links to
 * them in texts (ADR 0014, section 2). */

/** What one file may have: the CHECK of migration 0018, and what Kaneo takes
 * unless it is told otherwise. */
export const MAX_BYTES = 10 * 1024 * 1024;

export type Source = {
	/** The directory, with every link in its own path followed. */
	root: string;
	/** Where this Kaneo is, as browsers write it: `https://kaneo.example/`. */
	addresses: string[];
};

/** From what the operator gives: a directory, and each address that this Kaneo
 * has or had. With or without `/api`, as Kaneo itself takes its own. */
export async function sourceOf(
	dir: string,
	urls: string[],
	version = Bun.version,
): Promise<Source> {
	// The Markdown parser of 1.4.0 takes some texts for links that are none.
	if (!Bun.semver.satisfies(version, ">=1.4.4"))
		throw new Error(`--files needs Bun 1.4.4 or later, and this is ${version}`);
	const addresses = urls.map((value) => {
		const url = URL.canParse(value) ? new URL(value) : undefined;
		if (
			!url ||
			!/^https?:$/.test(url.protocol) ||
			url.username + url.password + url.search + url.hash
		)
			throw new Error(
				"--kaneo-url is not an address like https://kaneo.example",
			);
		return new URL(url.href.replace(/\/*(\/api)?\/*$/, "")).href;
	});
	const is = dir ? await stat(dir).catch(() => undefined) : undefined;
	if (!is?.isDirectory()) throw new Error("--files is not a directory");
	return { root: await realpath(dir), addresses };
}

const OUTSIDE = "its object_key leads out of the directory";

/** The bytes of a file, or why there are none. Its key is a text from a database,
 * so it may name nothing but what is below `root`, and no other file than the
 * storage would give for it: that takes `..` for a name. */
export async function bytesOf(
	root: string,
	key: string,
	size: number,
): Promise<Buffer | string> {
	if (key.split("/").some((part) => ["", ".", ".."].includes(part)))
		return OUTSIDE;
	try {
		const path = await realpath(join(root, key));
		if (!path.startsWith(root + sep)) return OUTSIDE;
		// A pipe would be waited for, and a link was followed above.
		const file = await open(
			path,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const found = await file.stat();
			if (!found.isFile()) return "is no file in the directory";
			if (!found.size) return "is empty";
			if (found.size > MAX_BYTES) return "has more than 10 MB";
			const bytes = await file.readFile();
			return bytes.length === size ? bytes : "has another size than Kaneo says";
		} finally {
			await file.close();
		}
	} catch (error) {
		const { code } = error as { code?: string };
		return code === "ENOENT" || code === "ENOTDIR"
			? "is not in the directory"
			: `cannot be read (${code})`;
	}
}

/** The size of a picture as a browser shows it, so a photo is turned as its EXIF
 * data says. None for what is no picture, for one whose first bytes are cut off or
 * say something absurd, and for AVIF where the system has no codec for it. It reads
 * those first bytes only, and no pixels. */
export async function sizeOf(bytes: Buffer) {
	try {
		const { width, height } = await new Bun.Image(bytes).metadata();
		return { width, height };
	} catch {
		return undefined;
	}
}

const ASSET = "/api/asset/";
/** A tag that the parser found: what it closes, or what it opens. */
const TAG = /^<(?:\/([a-z][a-z\d-]*)\s*|([a-z][a-z\d-]*)(?:[\s/][\s\S]*)?)>$/i;
const ATTRIBUTE = /\s([^\s=>"'/]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/g;
/** An address in the label of a reference, `[...]:`. That has 999 signs at most,
 * and no bracket without a backslash. */
const IN_LABEL = /\/api\/asset\/(?:\\[\s\S]|[^[\]\\]){0,999}\]:/;
const block = (inner: string) => `\n${inner}\n`;
/** What is no text stands between two NULs, which no text can have here. */
const LINK = "\0>";
const MARKUP = "\0 \0";

/** The text with each link to a file leading where `to` says, and nothing else
 * changed: neither what only looks like a link, as in code, nor how it is written.
 * `to` hears of every address of a file that is in the text. `ours` is true for a
 * link to this Kaneo, and only those can change.
 *
 * Bun's Markdown parser says what is a link, but not where it stands. So it gets a
 * copy in which each address has a number, and what it finds is looked up in the
 * text by that, letter by letter. */
export function relinked(
	text: string,
	addresses: string[],
	to: (id: string, ours: boolean) => string | undefined,
) {
	// The parser ends a comment at an empty line, finds tags in what is raw text for a
	// browser, and a number in a label breaks its reference. All of it is rare, so such
	// a text is left for a person, whole.
	if (/<(?:!--|textarea|script|style)/i.test(text) || IN_LABEL.test(text)) {
		for (const [, id] of text.matchAll(/\/api\/asset\/([\w-]+)/g))
			to(id, false);
		return text;
	}
	const at: number[] = [];
	const key = randomUUID().replaceAll("-", "");
	const copy = text
		.replace(/\/api\/asset\/(?=[\w-])/g, (_, index) => {
			at.push(index);
			return `/api/asset${at.length - 1}x${key}/`;
		})
		// Kaneo's editor forgets this quote.
		.replace(/(<kaneo-attachment [^<>`]*size="\d+) \/>/g, '$1" />');
	if (!at.length) return text;

	const marked = `([a-z][a-z\\d+.-]*://\\S*?)?/api/asset(\\d+)x${key}/([\\w-]+)`;
	const whole = new RegExp(`^${marked}(?=$|[?#])`, "i");
	const word = new RegExp(
		`^[\0(["'<|*~]*${marked}(?=[?#]|[\0.,;:!'")\\]>|*~]*$)`,
		"i",
	);
	const links = new Map<number, { server: string; id: string }>();
	const found = (match: RegExpExecArray | null) => {
		if (match) links.set(+match[2], { server: match[1] ?? "", id: match[3] });
	};

	const plain = (marks: string) =>
		marks.replace(new RegExp(`/api/asset\\d+x${key}/`, "g"), ASSET);
	const inline = (inner: string) => MARKUP + inner + MARKUP;
	const link = (inner: string, url: string) =>
		`${LINK}${url}\0${
			// Its text is no link of its own, unless it is this very address.
			whole.test(url) && plain(inner) === plain(url)
				? inner
				: inner
						.split("\0")
						.map((part, i) => (i % 2 ? `\0${part}\0` : part && "x"))
						.join("")
		}${MARKUP}`;
	const parts = Bun.markdown
		.render(
			copy,
			{
				text: (part) =>
					TAG.test(part) ? `\0${part}\0` : /^<[!?]/.test(part) ? "x" : part,
				codespan: () => "x",
				code: () => "\n",
				link: (inner, { href }) => link(inner, href),
				image: (_, { src }) => link("", src),
				emphasis: inline,
				strong: inline,
				strikethrough: inline,
				heading: block,
				paragraph: block,
				listItem: block,
				th: block,
				td: block,
			},
			// As the editor does: what follows a tag is Markdown again.
			{ noHtmlBlocks: true },
		)
		.split("\0");

	// What is left as text, with an `x` for what is in code or in a link already.
	let running = "";
	let code = 0;
	let label = 0;
	for (const [i, part] of parts.entries()) {
		if (i % 2 === 0) {
			running += code || label ? part && "x" : part;
			continue;
		}
		running += "\0";
		if (part.startsWith(">")) {
			if (!code) found(whole.exec(part.slice(1)));
			continue;
		}
		const [, closes, opens] = TAG.exec(part) ?? [];
		const name = closes ?? opens ?? "";
		if (/^(?:br|p|div|li|t[dhr]|h[1-6])$/i.test(name)) running += "\n";
		if (opens && !code)
			for (const [, attribute, ...values] of part.matchAll(ATTRIBUTE))
				if (/^(?:src|href|url|data-url)$/i.test(attribute))
					found(whole.exec(values.find((value) => value !== undefined) ?? ""));
		const step = closes ? -1 : 1;
		if (/^(?:code|pre)$/i.test(name)) code = Math.max(0, code + step);
		if (/^a$/i.test(name)) label = Math.max(0, label + step);
	}
	for (const one of running.split(/\s+/)) found(word.exec(one));

	let now = "";
	let done = 0;
	for (const [i, start] of at.entries()) {
		const { server, id } = links.get(i) ?? { server: "", id: "" };
		const from = start - server.length;
		const end = start + ASSET.length + id.length;
		const ours =
			id !== "" &&
			from >= done &&
			text.slice(from, end) === server + ASSET + id &&
			(!server ||
				(URL.canParse(server) && addresses.includes(new URL(server).href)));
		const path = to(
			ours ? id : (/^[\w-]+/.exec(text.slice(start + ASSET.length))?.[0] ?? ""),
			ours,
		);
		if (!ours || !path) continue;
		// What follows an address stays, and there is room for one of it.
		now +=
			text.slice(done, from) +
			(/[?#]/.test(text[end] ?? "") ? path.split("#")[0] : path);
		done = end;
	}
	return now + text.slice(done);
}
