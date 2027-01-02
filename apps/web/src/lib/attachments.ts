import { filePath } from "../../../../packages/contracts/src/tracker";

/** A picture or a file that a text shows or links to. */
export interface Attachment {
	kind: "picture" | "file";
	name: string;
	url: string;
}

/** In Markdown: a name, which may have brackets in it, and what can stand behind
 * an address. */
const NAME = String.raw`\[(?!!\[)(?:[^[\]\n]|\[[^[\]\n]{0,500}\]){0,500}\]`;
const TITLE = String.raw`(?: +(?:"[^"\n]{0,500}"|'[^'\n]{0,500}'))?`;

/** How a text names one: in Markdown, in the HTML that Kaneo's editor wrote, or
 * as nothing but the address of a file here. With the line ends around what
 * Kaneo puts on a line of its own, for a picture needs none. Each part is
 * bounded, because anybody may have written the text. The forms that it has to
 * know are in tests/helpers/file-forms.ts, which the import is held to as well. */
export const ATTACHMENT = new RegExp(
	[
		String.raw`\n{0,2}!${NAME}\([^()\s]{1,2000}${TITLE}\)\n{0,2}`,
		String.raw`\n{0,2}<img\s[^>]{1,4000}>\n{0,2}`,
		String.raw`\n{0,2}<kaneo-(?:attachment|embed)\s[^>]{1,4000}>(?:<\/kaneo-(?:attachment|embed)>)?\n{0,2}`,
		String.raw`${NAME}\(\/orgs\/[^()\s]{1,500}${TITLE}\)`,
		// An underscore behind it is a mark of Markdown's.
		String.raw`\/orgs\/[\w-]{1,128}\/v1\/files\/[\w-]{0,127}[A-Za-z\d-](?:#\d{1,5}x\d{1,5})?`,
	].join("|"),
);

const SIGNS: Record<string, string> = {
	"&quot;": '"',
	"&#39;": "'",
	"&lt;": "<",
	"&gt;": ">",
	"&amp;": "&",
};

/** The first that says something, on one line. */
const firstOf = (...names: (string | undefined)[]) =>
	names.map((name) => name?.replace(/\s+/g, " ").trim()).find(Boolean) ?? "";

/** What a piece of text that fits `ATTACHMENT` names. */
export function attachmentIn(piece: string): Attachment {
	const text = piece.trim();
	if (text.startsWith("<")) {
		const given = new Map(
			[...text.matchAll(/\s([a-z-]+)=(?:"([^"]*)"|'([^']*)')/g)].map(
				([, name, double, single]) => [
					name,
					(double ?? single).replace(
						/&(?:quot|#39|lt|gt|amp);/g,
						(sign) => SIGNS[sign],
					),
				],
			),
		);
		if (text.startsWith("<img"))
			return {
				kind: "picture",
				name: firstOf(given.get("alt"), given.get("title"), "Picture"),
				url: given.get("src") ?? "",
			};
		const url = given.get("url") ?? "";
		const name = firstOf(
			given.get("filename"),
			given.get("data-filename"),
			// It is nothing but an address.
			text.startsWith("<kaneo-embed") ? url.split("#")[0] : "File",
		);
		return { kind: "file", name, url };
	}
	const [, mark, name, url, ...titles] =
		/^(!?)\[((?:[^[\]]|\[[^[\]]*\])*)\]\((\S+)(?: +(?:"(.*)"|'(.*)'))?\)$/.exec(
			text,
		) ?? [];
	if (url === undefined) {
		const [address] = text.split("#");
		return { kind: "file", name: address, url: address };
	}
	return mark
		? { kind: "picture", name: firstOf(name, ...titles, "Picture"), url }
		: { kind: "file", name: firstOf(name, "File"), url };
}

/** Where it leads: to a file of this organization, to another server, or to a
 * Kaneo file that did not come over. Nowhere, if it is none of these. With the
 * size that a link here may have behind it (`filePath`): whoever wrote the text
 * can have put anything there. */
export function leadsTo(url: string, org: string) {
	const [, of, file] =
		/^\/orgs\/([\w-]+)\/v1\/files\/([\w-]+)(?:[?#].*)?$/.exec(url) ?? [];
	if (file && of === org) {
		const [, width, height] = /#([1-9]\d{0,4})x([1-9]\d{0,4})$/.exec(url) ?? [];
		const size = width ? { width: +width, height: +height } : undefined;
		return { own: filePath(org, file), size };
	}
	if (/^https?:\/\//i.test(url) && URL.canParse(url)) {
		const { href, host } = new URL(url);
		return { href, host };
	}
	return url.startsWith("/api/asset/") ? { lost: true } : undefined;
}
