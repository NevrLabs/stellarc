import { Effect } from "effect";
import { createTransport } from "nodemailer";
import { type Area, json, Refused, requirePlatformOwner } from "./area";
import { known } from "./conventions";
import { SNAPSHOT, type Sql, transaction } from "./db";
import { type Message, testMail } from "./mail-templates";
import { signInEmail, signInWindow } from "./sign-in";

/** Why a mail was not accepted. Never the server's own words: they can hold the
 * address, and what it was sent. */
type Failure =
	| "certificate"
	| "connection"
	| "dns"
	| "login"
	| "protocol"
	| "refused"
	| "timeout"
	| "tls"
	| "unknown";
type Sent =
	{ ok: true } | { ok: false; code: Failure; smtpStatus: number | null };
/** Hands one mail to the mail server. Never throws; ends within 20 s. */
export type Send = (message: Message) => Promise<Sent>;

/** What nodemailer calls them. */
const FAILURES: Record<string, Failure> = {
	EDNS: "dns",
	ECONNECTION: "connection",
	ESOCKET: "connection",
	ETLS: "tls",
	ETIMEDOUT: "timeout",
	EABORT: "timeout",
	EAUTH: "login",
	EENVELOPE: "refused",
	EMESSAGE: "refused",
	EPROTOCOL: "protocol",
};
function failed(error: unknown): Sent {
	const { code, originalCode, responseCode } = (error ?? {}) as Record<
		string,
		unknown
	>;
	const status = Number(responseCode);
	return {
		ok: false,
		// OpenSSL's names for a certificate that is not good, and for a server
		// that speaks no TLS here, or only an old one.
		code: /CERT|SELF_SIGNED|LEAF_SIGNATURE|INVALID_(CA|PURPOSE)/.test(
			String(originalCode),
		)
			? "certificate"
			: String(originalCode).startsWith("ERR_SSL_")
				? "tls"
				: (FAILURES[String(code)] ?? "unknown"),
		smtpStatus: status >= 200 && status <= 599 ? status : null,
	};
}

/** The address as mail is sent to it, or null: a name under `.invalid` never
 * has a mailbox (RFC 2606). */
const deliverable = (email: string) => {
	const address = signInEmail(email);
	return address?.endsWith(".invalid") ? null : address;
};

const STEP_MILLIS = 10_000;
/** Each step has its own limit, but a server that always says a little more
 * passes them all. */
const SEND_MILLIS = 20_000;

/** `smtps://user:password@host:465`, or `smtp://` with STARTTLS; nothing for
 * anything else. Nodemailer would read options from what follows the port,
 * `tls.rejectUnauthorized` too; an unescaped `/`, `?` or `#` in a password ends
 * up there as well. */
function mailServer(value: string) {
	try {
		const url = new URL(value);
		const secure = url.protocol === "smtps:";
		const host = url.hostname.replace(/^\[(.+)\]$/, "$1");
		const user = decodeURIComponent(url.username);
		const pass = decodeURIComponent(url.password);
		if (
			// Else `URL` takes line breaks and tabs out of a password.
			!/\s/.test(value) &&
			(secure || url.protocol === "smtp:") &&
			/^[A-Za-z0-9.:-]+$/.test(host) &&
			url.port !== "0" &&
			!user === !pass &&
			["", "/"].includes(url.pathname) &&
			!url.search &&
			!url.hash
		)
			return {
				host,
				port: Number(url.port) || (secure ? 465 : 587),
				secure,
				...(user ? { auth: { user, pass } } : {}),
			};
	} catch {
		// Not a URL, or not percent-encoded.
	}
	return undefined;
}

/** Mail through the SMTP server the environment names; nothing when it names
 * none. Half of it, or a value that is not exactly right, throws, without the
 * value: it holds a password. */
export function smtp(
	env: Record<string, string | undefined>,
	origin: string,
): Send | undefined {
	const { STELLARC_AUTH_SMTP_URL: address, STELLARC_AUTH_MAIL_FROM: sender } =
		env;
	if (!address && !sender) return undefined;
	if (!address || !sender)
		throw new Error(
			"STELLARC_AUTH_SMTP_URL and STELLARC_AUTH_MAIL_FROM are set together or not at all",
		);
	const from = deliverable(sender);
	if (!from)
		throw new Error("STELLARC_AUTH_MAIL_FROM must be one plain email address");
	const server = mailServer(address);
	if (!server)
		throw new Error(
			"STELLARC_AUTH_SMTP_URL must be smtps://user:password@host:465 or smtp://user:password@host:587, percent-encoded, with nothing after the port",
		);
	const plain =
		!server.secure &&
		env.STELLARC_AUTH_LOOPBACK_DEV === "1" &&
		// Not `localhost`: nodemailer asks a DNS server for it, which can answer
		// with another machine.
		["127.0.0.1", "::1"].includes(server.host);
	const transport = createTransport({
		...server,
		requireTLS: !server.secure && !plain,
		ignoreTLS: plain,
		// Said, not left out: NODE_TLS_REJECT_UNAUTHORIZED=0 changes the default.
		tls: { rejectUnauthorized: true, minVersion: "TLSv1.2" },
		// Else a server that offers no login is given the mail without one.
		forceAuth: "auth" in server,
		// The default is this machine's own name.
		name: new URL(origin).hostname,
		connectionTimeout: STEP_MILLIS,
		socketTimeout: STEP_MILLIS,
		disableFileAccess: true,
		disableUrlAccess: true,
	});
	return async ({ to, ...content }) => {
		try {
			await transport.sendMail({
				...content,
				from: { name: "Stellarc", address: from },
				to: { name: "", address: to },
				signal: AbortSignal.timeout(SEND_MILLIS),
			});
			return { ok: true };
		} catch (error) {
			return failed(error);
		}
	};
}

/** Someone's own address, the only one a test is sent to. Proven to be theirs:
 * else an owner could send to a stranger by giving that address as their own. */
const ownMailbox = Effect.fnUntraced(function* (sql: Sql, userId: string) {
	const [user] = yield* sql`
		SELECT name, email, "emailVerified" AS verified FROM "user" WHERE id = ${userId}`;
	if (!user?.verified) throw new Refused(409, "email_unverified");
	const address = deliverable(String(user.email));
	if (!address) throw new Refused(409, "email_undeliverable");
	return { name: String(user.name), address };
});

/** Mail, and the one request that sends it. */
export const area: Area = {
	restore: {},
	events: {
		"mail.test": { says: "A platform owner tried the mail", to: "platform" },
	},
	routes({ apps, origin, send, sql }) {
		// ponytail: in memory, per process, so a restart forgets them; 11-2 counts
		// them in its table.
		const attempts = signInWindow(5, 60 * 60_000);
		let sending = false;
		return [
			{
				method: "POST",
				path: "/v1/mail/test",
				deny: "manage.deny",
				caller: "person",
				async answer({ userId, body }) {
					const asked = await body();
					const { deliver, name, address } = await transaction(
						sql,
						Effect.gen(function* () {
							yield* requirePlatformOwner(sql, userId);
							// Nothing to choose, least of all who gets it.
							known(asked, []);
							if (!send) throw new Refused(409, "mail_not_configured");
							return { deliver: send, ...(yield* ownMailbox(sql, userId)) };
						}),
						SNAPSHOT,
					);
					// Waiting for a slow mail server holds one of the 8 places all
					// people share. One at a time, so that is all it ever holds.
					if (sending)
						throw new Refused(429, "mail_test_busy", {
							retry_after: SEND_MILLIS / 1000,
						});
					const wait = attempts(userId);
					if (wait)
						throw new Refused(429, "mail_test_limited", { retry_after: wait });
					const mail = testMail(address, name, origin);
					sending = true;
					const sent = await deliver(mail).finally(() => {
						sending = false;
					});
					const why = sent.ok
						? {}
						: { code: sent.code, smtp_status: sent.smtpStatus };
					await apps.record("mail.test", `user:${userId}`, "platform", {
						sent: sent.ok,
						...why,
					});
					if (!sent.ok) throw new Refused(502, "mail_failed", why);
					return json({ sent: true });
				},
			},
		];
	},
};
