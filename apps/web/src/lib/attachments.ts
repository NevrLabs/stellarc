import { filePath } from "../../../../packages/contracts/src/tracker";

/** A picture or a file that a text shows or links to. */
export interface Attachment {
	kind: "picture" | "file";
	name: string;
	url: string;
}

/** How a text names one: in Markdown, in the HTML that Kaneo's editor wrote, or
 * as nothing but the address of a file here. With the line ends around what
 * Kaneo puts on a line of its own, for a picture needs none. Each part is
 * bounded, because anybody may have written the text. */
export const ATTACHMENT =
	/\n{0,2}!\[[^\]\n]{0,500}\]\([^()\s]{1,2000}(?: +"[^"\n]{0,500}")?\)\n{0,2}|\n{0,2}<img [^>]{1,4000}>\n{0,2}|\n{0,2}<kaneo-attachment [^>]{1,4000}>(?:<\/kaneo-attachment>)?\n{0,2}|\[[^\]\n]{0,500}\]\(\/orgs\/[^()\s]{1,500}\)|\/orgs\/[\w-]{1,128}\/v1\/files\/[\w-]{1,128}(?:#\d{1,5}x\d{1,5})?/;

const SIGNS: Record<string, string> = {
	"&quot;": '"',
	"&#39;": "'",
	"&lt;": "<",
	"&gt;": ">",
	"&amp;": "&",
};

/** What a piece of text that fits `ATTACHMENT` names. */
export function attachmentIn(piece: string): Attachment {
	const text = piece.trim();
	if (text.startsWith("<")) {
		const given = new Map(
			[...text.matchAll(/ ([a-z-]+)="([^"]*)"/g)].map(([, name, value]) => [
				name,
				value.replace(/&(?:quot|#39|lt|gt|amp);/g, (sign) => SIGNS[sign]),
			]),
		);
		if (text.startsWith("<img"))
			return {
				kind: "picture",
				name: given.get("alt") || given.get("title") || "Picture",
				url: given.get("src") ?? "",
			};
		const name = given.get("filename") || given.get("data-filename") || "File";
		return { kind: "file", name, url: given.get("url") ?? "" };
	}
	const [, mark, name, url, title] =
		/^(!?)\[([^\]]*)\]\((\S+)(?: +"(.*)")?\)$/.exec(text) ?? [];
	if (url === undefined) {
		const [address] = text.split("#");
		return { kind: "file", name: address, url: address };
	}
	return mark
		? { kind: "picture", name: name || title || "Picture", url }
		: { kind: "file", name: name || "File", url };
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
