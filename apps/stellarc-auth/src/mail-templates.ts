import { escapeHtml } from "./sign-in";

/** One mail to one address. */
export type Message = {
	to: string;
	subject: string;
	text: string;
	html: string;
};

/** One line, whatever is in it: a name with a line break in it must not add a
 * header or a paragraph. Every control character, the line breaks of Unicode
 * and what turns the reading direction round become a space. */
const line = (text: string) =>
	text.replace(/[\p{Cc}\p{Zl}\p{Zp}\p{Bidi_Control}]+/gu, " ").trim();

/** The one layout, as text and as HTML. What it is given is text, all of it: no
 * caller can add markup, an image or tracking. */
export function layout(
	to: string,
	title: string,
	paragraphs: readonly string[],
): Message {
	const subject = line(title);
	const lines = paragraphs.map(line);
	return {
		to,
		subject,
		text: `${lines.join("\n\n")}\n`,
		html: `<!doctype html>
<html lang="en">
<head><meta charset="utf-8"><title>${escapeHtml(subject)}</title></head>
<body style="font-family: sans-serif; line-height: 1.5">
${lines.map((text) => `<p>${escapeHtml(text)}</p>`).join("\n")}
</body>
</html>
`,
	};
}

export const testMail = (to: string, name: string, origin: string) =>
	layout(to, "Test message from Stellarc Auth", [
		`Hello ${name},`,
		`You asked for this message at ${origin}. It arrived, so mail works.`,
	]);
