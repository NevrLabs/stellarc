/// <reference types="bun" />
// Type-checked by apps/web, whose settings the code it imports needs.
import { expect, test } from "bun:test";
import {
	ATTACHMENT,
	type Attachment,
	attachmentIn,
	leadsTo,
} from "../../apps/web/src/lib/attachments";

const HERE = "/orgs/acme/v1/files/f-1";
const pieces = (text: string) =>
	text
		.split(new RegExp(`(${ATTACHMENT.source})`))
		.map((part, i) => (i % 2 ? attachmentIn(part) : part));

test("every form that Kaneo's editor writes is a picture or a file with its name", () => {
	const picture = (name: string, url = HERE): Attachment => ({
		kind: "picture",
		name,
		url,
	});
	const file = (name: string): Attachment => ({
		kind: "file",
		name,
		url: HERE,
	});
	for (const [text, of] of [
		[`![a picture](${HERE})`, picture("a picture")],
		[`![](${HERE} "shot.png")`, picture("shot.png")],
		[`![](${HERE})`, picture("Picture")],
		[
			"![x](https://other.example/a.png)",
			picture("x", "https://other.example/a.png"),
		],
		[
			`<img src="${HERE}" alt="a &quot;b&quot; &amp;lt;" title="c.png" width="320">`,
			picture('a "b" &lt;'),
		],
		[`<img src="${HERE}" alt="" title="c.png">`, picture("c.png")],
		// Kaneo leaves out the quote after the size.
		[
			`<kaneo-attachment url="${HERE}" filename="a &gt; b.pdf" mime-type="application/pdf" size="12 />`,
			file("a > b.pdf"),
		],
		[
			`<kaneo-attachment data-type="attachment-card" data-url="${HERE}" data-filename="b.pdf" url="${HERE}"></kaneo-attachment>`,
			file("b.pdf"),
		],
		[`[c.pdf](${HERE})`, file("c.pdf")],
		[HERE, file(HERE)],
	] as const) {
		expect(pieces(text)).toEqual(["", of, ""]);
		expect(pieces(`before\n${text}\nafter`)).toEqual(
			of.kind === "picture" || text.startsWith("<")
				? ["before", of, "after"]
				: ["before\n", of, "\nafter"],
		);
	}
});

test("other text stays as it was written", () => {
	for (const text of [
		"Nothing of that",
		"[a page](https://other.example/)",
		"[x](javascript:hit=1)",
		"<b>bold</b> <image>",
		"![not closed](",
		"/orgs/acme/v1/tickets/t-1",
	])
		expect(pieces(text)).toEqual([text]);
});

test("only a file of this organization is its own, and nothing but http leads away", () => {
	expect(leadsTo(HERE, "acme")).toEqual({ own: HERE });
	expect(leadsTo(`${HERE}?download=1#top`, "acme")).toEqual({ own: HERE });
	expect(leadsTo("HTTPS://Other.example/a b.png", "acme")).toEqual({
		href: "https://other.example/a%20b.png",
		host: "other.example",
	});
	expect(leadsTo("/api/asset/abc", "acme")).toEqual({ lost: true });
	for (const url of [
		HERE.replace("acme", "globex"),
		`${HERE}/../../../../auth/sign-out`,
		"/orgs/acme/v1/files/../boards",
		`/x${HERE}`,
		`//other.example${HERE}`,
		"javascript:alert(1)",
		"data:image/png;base64,AAAA",
		"x",
		"",
	])
		expect(leadsTo(url, "acme"), url).toBeUndefined();
});

test("a long text is no work", () => {
	const start = performance.now();
	for (const part of ["![", "<img ", "<kaneo-attachment ", "[x](/orgs/", "\n"])
		pieces(part.repeat(50_000 / part.length));
	expect(performance.now() - start).toBeLessThan(2_000);
});
