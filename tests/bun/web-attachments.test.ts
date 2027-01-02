/// <reference types="bun" />
// Type-checked by apps/web, whose settings the code it imports needs.
import { expect, test } from "bun:test";
import {
	ATTACHMENT,
	attachmentIn,
	leadsTo,
} from "../../apps/web/src/lib/attachments";
import { FORMS } from "../helpers/file-forms";

const HERE = "/orgs/acme/v1/files/f-1";
const pieces = (text: string) =>
	text
		.split(new RegExp(`(${ATTACHMENT.source})`))
		.map((part, i) => (i % 2 ? attachmentIn(part) : part));

test("every form whose address the import changes is shown as what it is", () => {
	for (const { text, shown, rest = "" } of FORMS) {
		const here = (form: string) => form.replaceAll("LINK", HERE);
		const found = pieces(here(text));
		expect(
			found.filter((piece) => typeof piece !== "string"),
			text,
		).toEqual(
			shown.map(([kind, name, url = "LINK"]) => ({
				kind,
				name: here(name),
				url: here(url),
			})),
		);
		expect(found.filter((piece) => typeof piece === "string").join("")).toBe(
			rest,
		);
		if (rest || shown.length > 1) continue;
		// What has a place of its own needs no line end around it.
		const own = shown[0][0] === "picture" || text.trim().startsWith("<");
		const [before, , after] = pieces(`before\n${here(text)}\nafter`);
		expect([before, after]).toEqual(
			own ? ["before", "after"] : ["before\n", "\nafter"],
		);
	}
});

test("the size that an import puts behind an address is not for reading", () => {
	const file = { kind: "file", name: HERE, url: HERE } as const;
	expect(pieces(`${HERE}#64x32`)).toEqual(["", file, ""]);
	expect(pieces(`see <${HERE}#64x32> there`)).toEqual([
		"see <",
		file,
		"> there",
	]);
	expect(pieces(`_${HERE}#64x32_`)).toEqual(["_", file, "_"]);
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
	for (const url of [HERE, `${HERE}?download=1#top`])
		expect(leadsTo(url, "acme")?.own).toBe(HERE);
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

test("a link says how large its picture is, if it says something sensible", () => {
	const size = (behind: string) => {
		const to = leadsTo(`${HERE}${behind}`, "acme");
		expect(to?.own, behind).toBe(HERE);
		return to?.size;
	};
	expect(size("#640x480")).toEqual({ width: 640, height: 480 });
	expect(size("#1x99999")).toEqual({ width: 1, height: 99999 });
	for (const none of [
		"",
		"#",
		"#top",
		"#0x480",
		"#640x0",
		"#640",
		"#640x",
		"#x480",
		"#-640x480",
		"#6.4x4.8",
		"#1e3x480",
		"#0640x480",
		"#640x480x2",
		"#640x480;width:9999px",
		"#100000x480",
		`#${"9".repeat(400)}x480`,
		"#٦٤٠x٤٨٠",
		"?x#640 480",
	])
		expect(size(none), none).toBeUndefined();
	// Only for what is here.
	expect(leadsTo("https://other.example/a.png#640x480", "acme")?.size).toBe(
		undefined,
	);
});

test("a long text is no work", () => {
	const start = performance.now();
	for (const part of [
		"![",
		"<img ",
		"<kaneo-attachment ",
		"[x](/orgs/",
		"\n",
		"[a",
		"![[]",
		"<img a='",
	])
		pieces(part.repeat(50_000 / part.length));
	expect(performance.now() - start).toBeLessThan(2_000);
});
