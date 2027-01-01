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
export async function sourceOf(dir: string, urls: string[]): Promise<Source> {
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

/** What ends an address in the texts that Kaneo's editor writes, which are
 * Markdown with some HTML in it: `![](...)`, `<img src="...">`,
 * `<kaneo-attachment url="...">`. None of it can be in an address, so what is
 * between two of them is all of one, whoever's it is. */
const ENDS = /([\s"<>`]+)/;
/** One that leads to a file: what may be in front of it, its server if it names
 * one, the file, and what follows without being part of its name. */
const LINK =
	/^((?:[\w-]+=')?[!*_~|([]*)([A-Za-z]+:\/\/.*?)?\/api\/asset\/([\w-]+)(?=$|[?#)\]'*~|\\]|[.,;:!]+(?:$|[)\]'*]))/;
const ANY = /\/api\/asset\/([\w-]+)/g;

/** The text with each link that `to` has an answer for leading there, and nothing
 * else changed. `ours` is false for a link that is not plainly to this Kaneo. */
export function relinked(
	text: string,
	addresses: string[],
	to: (id: string, ours: boolean) => string | undefined,
) {
	const lead = (part: string) => {
		if (!part.includes("/api/asset/")) return part;
		const [all, before, address, id] = LINK.exec(part) ?? [];
		const ours =
			all !== undefined &&
			(address === undefined ||
				(URL.canParse(address) && addresses.includes(new URL(address).href)));
		const rest = ours ? part.slice(all.length) : part;
		for (const [, other] of rest.matchAll(ANY)) to(other, false);
		const path = ours ? to(id, true) : undefined;
		if (!path) return part;
		// What follows an address stays, and there is room for one of it.
		return before + (/^[?#]/.test(rest) ? path.split("#")[0] : path) + rest;
	};
	/** How many `[` are open. */
	let depth = 0;
	return text
		.split(ENDS)
		.map((word, i, all) => {
			if (i % 2) {
				if (/\n\s*\n/.test(word)) depth = 0;
				return word;
			}
			const before = all[i - 1] ?? "";
			const attribute =
				(before === '"' && all[i - 2].endsWith("=")) || /^[\w-]+='/.test(word);
			if (attribute || before.endsWith("<")) return lead(word);
			// In Markdown a text goes on to its link with `](`. An address can have
			// that in it too, so it parts nothing unless it ends such a text.
			const parts: string[] = [];
			let inLink = false;
			for (const [n, part] of word.split("](").entries()) {
				if (n && (inLink || !depth)) parts.push(`${parts.pop()}](${part}`);
				else {
					parts.push(part);
					if (n) depth--;
					inLink = n > 0;
				}
				if (part.includes(")")) inLink = false;
				for (const [sign] of part.matchAll(/[[\]]/g))
					depth = Math.max(0, depth + (sign === "[" ? 1 : -1));
			}
			return parts.map(lead).join("](");
		})
		.join("");
}
