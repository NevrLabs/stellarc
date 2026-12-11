// Server-built MIME for the typed Gmail send (S6 D11). The model supplies
// fields, never MIME: header-injection characters are refused, `From` is the
// connection's mailbox and never an input, and there are no attachments and no
// HTML. Pure and host-side: integration modules cannot import it.
export type SendInput = {
	to: string[];
	cc?: string[];
	bcc?: string[];
	subject: string;
	text: string;
};

// Raw MIME bound, chosen so base64url of it plus the JSON envelope and the
// URL stay inside the executor's 8 KiB request limit.
export const maxMimeBytes = 4800;
const maxRecipients = 20;
// Plain addr-spec only: no display name, comma, angle bracket, quote, space or
// control character can appear, so a recipient can never smuggle a header.
const addrSpec =
	/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const isAddress = (value: unknown): value is string =>
	typeof value === "string" && value.length <= 254 && addrSpec.test(value);
const hasControl = (text: string) =>
	[...text].some((c) => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

const recipients = (value: unknown): string[] | undefined => {
	if (value === undefined) return [];
	if (!Array.isArray(value) || !value.every(isAddress)) return undefined;
	return value as string[];
};

/** The typed send, checked: undefined when any field is refused. */
export function parseSend(body: unknown): SendInput | undefined {
	if (!body || typeof body !== "object" || Array.isArray(body))
		return undefined;
	const record = body as Record<string, unknown>;
	if (
		Object.keys(record).some(
			(key) => !["to", "cc", "bcc", "subject", "text"].includes(key),
		)
	)
		return undefined;
	const to = recipients(record.to);
	const cc = recipients(record.cc);
	const bcc = recipients(record.bcc);
	if (!to?.length || !cc || !bcc) return undefined;
	if (to.length + cc.length + bcc.length > maxRecipients) return undefined;
	const { subject, text } = record;
	if (
		typeof subject !== "string" ||
		subject.length > 200 ||
		hasControl(subject) ||
		typeof text !== "string" ||
		text.length < 1 ||
		text.includes("\0")
	)
		return undefined;
	return {
		to,
		...(cc.length ? { cc } : {}),
		...(bcc.length ? { bcc } : {}),
		subject,
		text,
	};
}

/** The MIME message, CRLF-separated. Subject and body are base64 so no field
 * value can ever reach a header line unencoded. */
export function buildMime(input: SendInput, from: string): string {
	if (!isAddress(from)) throw new Error("invalid_mailbox");
	// Non-ASCII subjects use one RFC 2047 encoded word (Gmail accepts it
	// beyond the 75-character guideline; the subject is bounded at 200).
	const subject = /^[\x20-\x7e]*$/.test(input.subject)
		? input.subject
		: `=?UTF-8?B?${b64(input.subject)}?=`;
	const body = b64(input.text.replace(/\r\n|\r|\n/g, "\r\n"));
	const wrapped = body.match(/.{1,76}/g) ?? [];
	return [
		`From: ${from}`,
		`To: ${input.to.join(", ")}`,
		...(input.cc ? [`Cc: ${input.cc.join(", ")}`] : []),
		...(input.bcc ? [`Bcc: ${input.bcc.join(", ")}`] : []),
		`Subject: ${subject}`,
		"MIME-Version: 1.0",
		'Content-Type: text/plain; charset="UTF-8"',
		"Content-Transfer-Encoding: base64",
		"",
		...wrapped,
		"",
	].join("\r\n");
}

const placeholderMailbox = "sender@placeholder.invalid";

/** Pure pre-authority check: the typed send is acceptable and fits. */
export function validateSend(body: unknown): boolean {
	const parsed = parseSend(body);
	if (!parsed) return false;
	return (
		Buffer.byteLength(buildMime(parsed, placeholderMailbox)) <= maxMimeBytes
	);
}

/** base64url of the MIME, as the Gmail `raw` field. */
export function buildSendRaw(body: unknown, from: string): string {
	const parsed = parseSend(body);
	if (!parsed) throw new Error("invalid_send");
	const mime = buildMime(parsed, from);
	if (Buffer.byteLength(mime) > maxMimeBytes) throw new Error("mime_too_large");
	return Buffer.from(mime, "utf8").toString("base64url");
}
