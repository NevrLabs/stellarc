import { createHash, randomBytes, scrypt, timingSafeEqual } from "node:crypto";
import { verifyPassword } from "better-auth/crypto";
import { Refused } from "./area";

/** Better Auth's own limit, at sign-in too. */
export const MAX_PASSWORD = 128;
/** How long the list of known passwords may take to answer. */
const BREACH_MILLIS = 3000;

/** The settings that a new password is held to (`settings.ts`). */
export type PasswordRule = {
	password_min_length: number;
	password_breach_check: boolean;
};
/** As the step `passwords` makes them, for a database that does not have it yet. */
export const DEFAULT_RULE: PasswordRule = {
	password_min_length: 15,
	password_breach_check: true,
};

/** What is hashed of it, however it was typed. */
export const typed = (password: string) => password.normalize("NFKC");

/** Whether it is on the public list of passwords that were stolen somewhere. Only five
 * characters of its SHA-1 leave this server. When it does not answer, nothing is set. */
/** The list's own answer, by its lines: something on the path that answers for the host
 * with anything else is not the list, and nothing is set then. Padding always gives lines. */
async function listed(password: string) {
	const sha = createHash("sha1").update(password).digest("hex").toUpperCase();
	const answer = await fetch(
		`https://api.pwnedpasswords.com/range/${sha.slice(0, 5)}`,
		{
			headers: {
				"Add-Padding": "true",
				"User-Agent": "Stellarc Auth password check",
			},
			signal: AbortSignal.timeout(BREACH_MILLIS),
		},
	);
	const text = await answer.text();
	if (!answer.ok || !text.trim()) throw new Error("Not the list");
	const suffix = sha.slice(5);
	let found = false;
	for (const sent of text.split("\r\n")) {
		// A whole record or nothing: a cut or garbled line could pass a stolen
		// password as unknown.
		// Padding is a record too, with a count of 0: no match.
		const record = /^([0-9A-F]{35}):(\d+)$/.exec(sent);
		if (!record) throw new Error("Not the list");
		if (record[1] === suffix && Number(record[2]) > 0) found = true;
	}
	return found;
}
async function isBreached(password: string) {
	try {
		return await listed(password);
	} catch {
		throw new Refused(503, "breach_check_unavailable");
	}
}

/** Refuses a password that nobody should have. **Every path on which somebody chooses
 * one asks this**, before the transaction: it may ask another server. */
export async function checkNewPassword(
	password: string,
	address: string,
	{ password_min_length: min, password_breach_check }: PasswordRule,
) {
	const text = typed(password);
	// A longer one, as typed, could be set and never be used to sign in.
	if (Math.max(password.length, text.length) > MAX_PASSWORD)
		throw new Refused(400, "password_too_long", { max: MAX_PASSWORD });
	if ([...text].length < min)
		throw new Refused(400, "password_too_short", { min });
	// A browser's password field strips line breaks: never typeable.
	if (/[\r\n]/.test(text)) throw new Refused(400, "password_line_break");
	const own = typed(address).toLowerCase();
	if ([own, own.split("@")[0]].includes(text.toLowerCase()))
		throw new Refused(400, "password_is_email");
	if (password_breach_check && (await isBreached(text)))
		throw new Refused(400, "password_compromised");
}

/** What a person is told of a refused password; nothing for any other refusal. */
export const passwordAlert = ({ reason, detail }: Refused) =>
	({
		password_too_long: `The password must not be longer than ${detail?.max} characters.`,
		password_too_short: `The password must have at least ${detail?.min} characters.`,
		password_line_break: "The password must not contain line breaks.",
		password_is_email: "The password must not be the email address.",
		password_compromised:
			"This password is on a public list of stolen passwords. Choose another one.",
		password_mismatch: "The two passwords are not the same.",
		password_unchanged: "This is the password there is already.",
		breach_check_unavailable:
			"The password could not be compared with the list of stolen ones, so nothing was changed. Try again in a moment.",
	})[reason];

const derive = (password: string, salt: Buffer, p: number) =>
	new Promise<Buffer>((resolve, reject) =>
		scrypt(
			typed(password),
			salt,
			64,
			{ N: 2 ** 15, r: 8, p, maxmem: 64 * 1024 * 1024 },
			(error, key) => (error ? reject(error) : resolve(key)),
		),
	);
/** `scrypt$<log2 N>$<r>$<p>$<salt>$<key>`: it says how it was made, so that a stronger
 * one can follow it. */
const NEW = /^scrypt\$15\$8\$3\$([0-9a-f]{32})\$([0-9a-f]{128})$/;
/** Better Auth's, which does not say so: N = 2^14, r = 16, p = 1. */
const OLD = /^[0-9a-f]{32}:[0-9a-f]{128}$/;
/** A hash that a sign-in can check. */
export const isOwnHash = (hash: string) => NEW.test(hash) || OLD.test(hash);
/** One that the next sign-in stores anew. */
export const isOldHash = (hash: string) => !NEW.test(hash);

/** Not `Bun.password`: the issuer is to run where there is no Bun too. */
export async function hashPassword(password: string) {
	const salt = randomBytes(16);
	const key = await derive(password, salt, 3);
	return `scrypt$15$8$3$${salt.toString("hex")}$${key.toString("hex")}`;
}

export async function verifyHash({
	hash,
	password,
}: {
	hash: string;
	password: string;
}) {
	const [, salt, key] = NEW.exec(hash) ?? [];
	if (salt && key)
		return timingSafeEqual(
			await derive(password, Buffer.from(salt, "hex"), 3),
			Buffer.from(key, "hex"),
		);
	const right = await verifyPassword({ hash, password });
	// The old one is a third of the work. The rest too, or the time of an answer would say
	// which addresses have an account, by those who have not signed in since.
	await derive(password, randomBytes(16), 2);
	return right;
}
