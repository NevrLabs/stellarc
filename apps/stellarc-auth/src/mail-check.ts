import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { type AddressInfo, connect, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer as createTlsServer, type TlsOptions } from "node:tls";
import {
	type App,
	as,
	check,
	cookie,
	env,
	expect,
	json,
	origin,
	owner,
	rows,
	scenario,
	start,
	why,
} from "./check-harness";
import { smtp } from "./mail";
import { layout } from "./mail-templates";
import { stellarcAuthApp } from "./main";

const FROM = "auth@mail.test";
const OWNER = "owner@mail.test";
const PASSWORD = "mail-server password/1";
const LOGIN = `mailer:${encodeURIComponent(PASSWORD)}`;
const CREDENTIALS = Buffer.from(`\0mailer\0${PASSWORD}`).toString("base64");

/** Our own authority and what it signed, and one certificate nobody signed. */
const dir = mkdtempSync(join(tmpdir(), "stellarc-mail-"));
function certificate(name: string, names: string, ...more: string[]) {
	const made = Bun.spawnSync(
		[
			..."openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes -days 2".split(
				" ",
			),
			...["-keyout", `${name}.key`, "-out", `${name}.pem`],
			...["-subj", `/CN=${name}`, "-addext", `subjectAltName=${names}`],
			...more,
		],
		{ cwd: dir },
	);
	assert.equal(made.exitCode, 0, made.stderr.toString());
	return {
		key: readFileSync(join(dir, `${name}.key`)),
		cert: readFileSync(join(dir, `${name}.pem`)),
	};
}
const HERE = "DNS:localhost,IP:127.0.0.1";
certificate("authority", "DNS:authority.test");
const signed = ["-CA", "authority.pem", "-CAkey", "authority.key"];
const good = certificate("good", HERE, ...signed);
const elsewhere = certificate("elsewhere", "DNS:elsewhere.test", ...signed);
const selfSigned = certificate("self", HERE);

/** How a mail server behaves; `heard` is every line it was sent, `mails` what
 * it accepted. */
type Manner = {
	/** The certificate, for TLS from the first byte. */
	tls?: TlsOptions;
	/** Or for after STARTTLS, which is offered then. */
	starttls?: typeof good;
	noLogin?: boolean;
	/** Its answer to a command, instead of the usual one. */
	says?: Record<string, string>;
	/** Where, if not at 127.0.0.1. */
	host?: string;
	/** What it does instead of speaking. */
	instead?: (socket: Socket) => void;
};
const closing: (() => void)[] = [];
async function mailServer(manner: Manner = {}) {
	const heard: string[] = [];
	const mails: string[] = [];
	const sockets = new Set<Socket>();
	const { says = {} } = manner;
	const listening = async (
		serve: (socket: Socket) => void,
		tls?: TlsOptions,
	) => {
		const each = (socket: Socket) => {
			sockets.add(socket);
			socket.on("close", () => sockets.delete(socket));
			socket.on("error", () => {});
			serve(socket);
		};
		const server = tls ? createTlsServer(tls, each) : createServer(each);
		// A handshake the client refused.
		server.on("tlsClientError", () => {});
		await new Promise<void>((done) =>
			server.listen(0, manner.host ?? "127.0.0.1", done),
		);
		closing.push(() => {
			for (const socket of sockets) socket.destroy();
			server.close();
		});
		return (server.address() as AddressInfo).port;
	};
	const speak = (socket: Socket, encrypted: boolean) => {
		let rest = "";
		let data: string[] | undefined;
		const say = (line: string) => socket.write(`${line}\r\n`);
		const hear = (chunk: Buffer) => {
			const lines = (rest + chunk.toString("utf8")).split("\r\n");
			rest = lines.pop() ?? "";
			for (const line of lines) {
				if (data) {
					if (line === ".") {
						mails.push(data.join("\r\n"));
						data = undefined;
						say("250 taken");
					} else data.push(line);
					continue;
				}
				heard.push(encrypted ? line : `plain ${line}`);
				const command = line.split(" ")[0].toUpperCase();
				if (says[command]) say(says[command]);
				else if (command === "EHLO") {
					say("250-hello");
					if (manner.starttls && !encrypted) say("250-STARTTLS");
					if (!manner.noLogin) say("250-AUTH PLAIN");
					say("250 SMTPUTF8");
				} else if (command === "AUTH") say("235 in");
				else if (command === "DATA") {
					data = [];
					say("354 go on");
				} else if (command === "STARTTLS" && upgraded) {
					socket.off("data", hear);
					const inner = connect(upgraded, "127.0.0.1");
					inner.on("error", () => {});
					inner.on("close", () => socket.destroy());
					socket.on("close", () => inner.destroy());
					say("220 go on");
					socket.pipe(inner).pipe(socket);
				} else say(command === "STARTTLS" ? "502 no" : "250 ok");
			}
		};
		socket.on("data", hear);
		return say;
	};
	// Its other half: what was piped there speaks TLS, and is not greeted again.
	const upgraded = manner.starttls
		? await listening((socket) => void speak(socket, true), manner.starttls)
		: undefined;
	const port = await listening(
		(manner.instead &&
			((socket) => {
				// Reads, or it would never see that the other side has gone.
				socket.resume();
				manner.instead?.(socket);
			})) ??
			((socket) => speak(socket, !!manner.tls)(says.greeting ?? "220 hello")),
		manner.tls,
	);
	return {
		heard,
		mails,
		port,
		says,
		sockets,
		hangUp() {
			for (const socket of sockets) socket.destroy();
		},
	};
}
type MailServer = Awaited<ReturnType<typeof mailServer>>;

/** Mail as development has it: without TLS, to this machine only. */
const loopback = (port: number, login = "") => ({
	STELLARC_AUTH_LOOPBACK_DEV: "1",
	STELLARC_AUTH_SMTP_URL: `smtp://${login}127.0.0.1:${port}`,
	STELLARC_AUTH_MAIL_FROM: FROM,
});
const sender = (settings: Record<string, string>) => {
	const send = smtp(settings, origin);
	assert.ok(send, "mail is on");
	return send;
};
const message = layout("someone@mail.test", "Hello", ["Hello."]);

/** What came of sending to each of these addresses, in a process that trusts
 * our authority: that is decided when a process starts. */
async function trusting(urls: string[], more: Record<string, string> = {}) {
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const { smtp } = await import(process.env.MAIL);
			const { urls, from, origin, message } = JSON.parse(process.env.WHAT);
			const sent = [];
			for (const url of urls)
				sent.push(await smtp({ STELLARC_AUTH_SMTP_URL: url, STELLARC_AUTH_MAIL_FROM: from }, origin)(message));
			console.log(JSON.stringify(sent));`,
		],
		{
			env: {
				PATH: process.env.PATH,
				MAIL: `${import.meta.dir}/mail.ts`,
				WHAT: JSON.stringify({ urls, from: FROM, origin, message }),
				NODE_EXTRA_CA_CERTS: join(dir, "authority.pem"),
				...more,
			},
			stdout: "pipe",
			stderr: "inherit",
		},
	);
	const said = await new Response(child.stdout).text();
	assert.equal(await child.exited, 0, "the sending process");
	return JSON.parse(said) as unknown[];
}
const CERTIFICATE = { ok: false, code: "certificate", smtpStatus: null };

type Handler = (request: Request) => Promise<Response>;
const testSend = (
	{ handler }: { handler: Handler },
	headers: Record<string, string>,
	body: unknown = {},
	method = "POST",
) =>
	handler(
		new Request(`${origin}/v1/mail/test`, {
			method,
			headers: {
				"content-type": "application/json",
				"sec-fetch-site": "same-origin",
				...headers,
			},
			...(method === "GET" ? {} : { body: JSON.stringify(body) }),
		}),
	);
/** An issuer of its own, so with its own count of test sends. */
async function using(
	settings: Record<string, string>,
	run: (app: App) => Promise<void>,
) {
	const app = await stellarcAuthApp({ ...env, ...settings });
	try {
		await run(app);
	} finally {
		await app.dispose();
	}
}
const audited = async () =>
	(
		await owner`
			SELECT actor, subject, detail FROM auth_audit WHERE kind = 'mail.test' ORDER BY id`
	).map(({ actor, subject, detail }) => ({ actor, subject, detail }));

await check(async () => {
	await start();
	await owner`UPDATE "user" SET email = replace(email, '@identity.invalid', '@mail.test')`;
	const me = { origin, cookie: await cookie("owner-user") };

	await scenario("half-or-bad-settings-stop-the-start-unsaid", async () => {
		const url = `smtps://${LOGIN}@localhost`;
		const both = (server: string, from = FROM) => ({
			STELLARC_AUTH_SMTP_URL: server,
			STELLARC_AUTH_MAIL_FROM: from,
		});
		for (const [name, settings] of Object.entries({
			"no sender": { STELLARC_AUTH_SMTP_URL: url },
			"an empty sender": both(url, ""),
			"no server": { STELLARC_AUTH_MAIL_FROM: FROM },
			"an empty server": both(""),
			"no address": both(url, "nobody"),
			"a name and an address": both(url, `Stellarc <${FROM}>`),
			"two senders": both(url, `${FROM},${FROM}`),
			"a header in the sender": both(url, `${FROM}\r\nBcc: x@mail.test`),
			"a sender that is nowhere": both(url, "auth@identity.invalid"),
			http: both(`http://${LOGIN}@localhost`),
			"no scheme": both(`${LOGIN}@localhost`),
			"no host": both(`smtps://${LOGIN}@`),
			"port 0": both(`${url}:0`),
			"a port that is none": both(`${url}:x`),
			"a user without a password": both("smtps://mailer@localhost"),
			"a password without a user": both("smtps://:mailer@localhost"),
			"a password not percent-encoded": both("smtps://m:50%@localhost"),
			"a query": both(`${url}?tls.rejectUnauthorized=false`),
			"a hash": both(`${url}#x`),
			"a path": both(`${url}/x`),
			"a line break in the password": both(
				"smtps://mailer:pass\nword@localhost",
			),
		})) {
			const error = await stellarcAuthApp({ ...env, ...settings }).then(
				async (app) => {
					await app.dispose();
					throw new Error(`started with ${name}`);
				},
				(error: Error) => error,
			);
			assert.match(error.message, /^STELLARC_AUTH_(SMTP_URL|MAIL_FROM) /, name);
			// The whole of it: an invalid URL is a property of the usual error.
			const said = Bun.inspect(error);
			assert.ok(!said.includes(LOGIN) && !said.includes(PASSWORD), name);
		}
		for (const fine of [
			url,
			`${url}:2465/`,
			`smtp://${LOGIN}@mail.test`,
			"smtp://[::1]:25",
		])
			sender(both(fine));
		assert.equal(smtp({}, origin), undefined, "off");
		assert.equal(smtp(both("", ""), origin), undefined, "off when empty");
	});

	await scenario("no-value-can-add-markup-or-a-line", async () => {
		// Vertical tab, form feed, the C1 next line, Unicode's line and paragraph
		// separators, and a right-to-left override.
		const breaks = [
			"\r\n",
			"\r",
			"\n",
			"\0",
			"\v",
			"\f",
			"\u0085",
			"\u2028",
			"\u2029",
			"\u202e",
		];
		for (const found of breaks) {
			const { subject, text, html } = layout(
				OWNER,
				`Join Acme${found}Bcc: x@mail.test`,
				[`Join Acme${found}now`],
			);
			const name = JSON.stringify(found);
			assert.equal(subject, "Join Acme Bcc: x@mail.test", name);
			assert.equal(text, "Join Acme now\n", name);
			assert.ok(html.includes("<p>Join Acme now</p>"), name);
		}
		const link = `<a href=x>"Acme" & 'co'</a>`;
		const { text, html } = layout(OWNER, link, [link]);
		assert.equal(text, `${link}\n`, "text is as given");
		assert.ok(!/<a|href=x>|"Acme"|'co'| & /.test(html), html);
		assert.equal(html.match(/&#60;a href=x&#62;/g)?.length, 2, "shown as text");
	});

	await scenario("no-subject-adds-a-header-on-the-wire", async () => {
		const server = await mailServer();
		const send = sender(loopback(server.port));
		// The last two become CR and LF for whoever keeps only the low byte.
		for (const found of ["\r\n", "\n", "\u2028", "\u560d\u560a"]) {
			// Past the layout too, which would take most of them out.
			for (const mail of [
				layout("someone@mail.test", `Acme${found}Bcc: x@mail.test`, ["Hello."]),
				{ ...message, subject: `Acme${found}Bcc: x@mail.test` },
			])
				assert.deepEqual(await send(mail), { ok: true });
		}
		assert.equal(server.mails.length, 8);
		for (const mail of server.mails) {
			const head = mail.split("\r\n\r\n")[0];
			assert.ok(!/^\s*bcc:|[\n\r]\s*bcc:/im.test(head), head);
			assert.match(head, /^From: Stellarc <auth@mail\.test>\r$/m);
			assert.match(head, /^To: someone@mail\.test\r$/m);
			assert.ok(!/nodemailer/i.test(head), head);
		}
		assert.deepEqual(
			[...new Set(server.heard)],
			[
				`plain EHLO ${new URL(origin).hostname}`,
				`plain MAIL FROM:<${FROM}>`,
				"plain RCPT TO:<someone@mail.test>",
				"plain DATA",
			],
			"one recipient, and this machine's name is not said",
		);
	});

	await scenario(
		"the-certificate-is-always-checked",
		async () => {
			const direct = await mailServer({ tls: good });
			const upgraded = await mailServer({ starttls: good });
			const bad: MailServer[] = [];
			const refused: string[] = [];
			for (const certificate of [selfSigned, elsewhere]) {
				const tls = await mailServer({ tls: certificate });
				const starttls = await mailServer({ starttls: certificate });
				bad.push(tls, starttls);
				for (const host of ["localhost", "127.0.0.1"])
					refused.push(
						`smtps://${LOGIN}@${host}:${tls.port}`,
						`smtp://${LOGIN}@${host}:${starttls.port}`,
					);
			}
			const accepted = ["localhost", "127.0.0.1"].flatMap((host) => [
				`smtps://${LOGIN}@${host}:${direct.port}`,
				`smtp://${LOGIN}@${host}:${upgraded.port}`,
			]);
			assert.deepEqual(
				await trusting([...accepted, ...refused], {
					// What people set to make a warning go away.
					NODE_TLS_REJECT_UNAUTHORIZED: "0",
				}),
				[
					...accepted.map(() => ({ ok: true })),
					...refused.map(() => CERTIFICATE),
				],
			);
			for (const server of [direct, upgraded]) {
				assert.equal(server.mails.length, 2);
				assert.ok(server.heard.includes(`AUTH PLAIN ${CREDENTIALS}`));
			}
			assert.deepEqual(
				[...new Set(upgraded.heard.filter((line) => line.startsWith("plain")))],
				[`plain EHLO ${new URL(origin).hostname}`, "plain STARTTLS"],
				"nothing else before the certificate",
			);
			for (const { heard, mails } of bad)
				assert.ok(!/AUTH|MAIL/.test(heard.join()) && !mails.length);
			// The good one too, where our authority is not trusted.
			for (const url of accepted)
				assert.deepEqual(
					await sender({
						STELLARC_AUTH_SMTP_URL: url,
						STELLARC_AUTH_MAIL_FROM: FROM,
						// It lets this machine do without TLS, never without the check.
						...(url.startsWith("smtps:")
							? { STELLARC_AUTH_LOOPBACK_DEV: "1" }
							: {}),
					})(message),
					CERTIFICATE,
				);
		},
		20_000,
	);

	await scenario("no-starttls-or-no-login-is-no-mail", async () => {
		const manner = { noLogin: true, says: { AUTH: "502 no" } };
		const server = await mailServer(manner);
		const other = await mailServer({ ...manner, host: "127.0.0.2" });
		// Only development may do without, and only on this machine's own name.
		for (const [host, { port }, dev] of [
			["127.0.0.1", server, ""],
			["127.0.0.1", server, "true"],
			["127.0.0.2", other, "1"],
			// A DNS server may say that it is another machine.
			["localhost", server, "1"],
		] as const)
			assert.deepEqual(
				await sender({
					STELLARC_AUTH_SMTP_URL: `smtp://${LOGIN}@${host}:${port}`,
					STELLARC_AUTH_MAIL_FROM: FROM,
					STELLARC_AUTH_LOOPBACK_DEV: dev,
				})(message),
				{ ok: false, code: "tls", smtpStatus: 502 },
				`${host} ${dev}`,
			);
		for (const { heard } of [server, other])
			assert.ok(!/AUTH|MAIL/.test(heard.join()), "no password in clear");
		assert.deepEqual(
			await sender(loopback(server.port, `${LOGIN}@`))(message),
			{ ok: false, code: "login", smtpStatus: 502 },
		);
		assert.deepEqual([...server.mails, ...other.mails], []);
		// Nor to the wrong port, or to TLS that is no longer safe.
		const old = { minVersion: "TLSv1", maxVersion: "TLSv1.1" } as const;
		for (const { port } of [
			await mailServer(),
			await mailServer({ tls: { ...good, ...old } }),
		])
			assert.deepEqual(
				await sender({
					STELLARC_AUTH_SMTP_URL: `smtps://localhost:${port}`,
					STELLARC_AUTH_MAIL_FROM: FROM,
				})(message),
				{ ok: false, code: "tls", smtpStatus: null },
			);
	});

	await scenario(
		"a-server-that-is-silent-or-never-done-is-given-up",
		async () => {
			const silent = await mailServer({ instead: () => {} });
			const hushed = await mailServer({
				instead: (socket) => void socket.write("220 hello\r\n"),
			});
			// Always a little more of the same answer.
			const slow = await mailServer({
				instead(socket) {
					socket.write("220 hello\r\n");
					const more = setInterval(() => socket.write("250-more\r\n"), 200);
					socket.on("close", () => clearInterval(more));
				},
			});
			const began = Date.now();
			const timed = async (sent: Promise<unknown>) => ({
				sent: await sent,
				// To the ten, for a busy machine.
				seconds: Math.floor((Date.now() - began + 1000) / 10_000) * 10,
			});
			const timeout = { ok: false, code: "timeout", smtpStatus: null };
			assert.deepEqual(
				await Promise.all([
					timed(sender(loopback(silent.port))(message)),
					timed(
						sender({
							STELLARC_AUTH_SMTP_URL: `smtps://localhost:${silent.port}`,
							STELLARC_AUTH_MAIL_FROM: FROM,
						})(message),
					),
					timed(sender(loopback(hushed.port))(message)),
					timed(sender(loopback(slow.port))(message)),
				]),
				[
					{ sent: timeout, seconds: 10 },
					{ sent: timeout, seconds: 10 },
					{ sent: timeout, seconds: 10 },
					{ sent: timeout, seconds: 20 },
				],
			);
			// Nor is the connection kept: at most 5 s for a polite end.
			for (let i = 0; i < 60 && slow.sockets.size; i++) await Bun.sleep(100);
			assert.equal(
				slow.sockets.size + silent.sockets.size + hushed.sockets.size,
				0,
			);
		},
		40_000,
	);

	await scenario("only-the-platform-owner-and-only-to-themselves", async () => {
		await using({}, async (app) => {
			assert.equal(
				await why(await testSend(app, me), 409),
				"mail_not_configured",
			);
		});
		const server = await mailServer();
		await using(loopback(server.port), async (app) => {
			const bob = as({ cookie: await cookie("bob") });
			for (const [reason, status, headers, body, method] of [
				["platform_owner_required", 403, bob],
				["platform_owner_required", 403, bob, { to: "x@mail.test" }],
				["sign_in_required", 401, as({})],
				["origin_denied", 403, { cookie: me.cookie }],
				["origin_denied", 403, { ...me, origin: "https://x.auth.invalid" }],
				["cross_site_refused", 403, { ...me, "sec-fetch-site": "same-site" }],
				["invalid_request", 400, me, { to: "x@mail.test" }],
				["invalid_request", 400, me, { email: OWNER }],
				["object_required", 400, me, ["x@mail.test"]],
				["not_found", 404, me, undefined, "GET"],
			] as const)
				assert.equal(
					await why(
						await testSend(app, headers as typeof me, body, method),
						status,
					),
					reason,
				);
			const before = await audited();
			// Their address may be a stranger's, or nobody's.
			for (const [reason, change, back] of [
				[
					"email_unverified",
					owner`UPDATE "user" SET "emailVerified" = false WHERE id = 'owner-user'`,
					owner`UPDATE "user" SET "emailVerified" = true WHERE id = 'owner-user'`,
				],
				[
					"email_undeliverable",
					owner`UPDATE "user" SET email = 'owner@identity.invalid' WHERE id = 'owner-user'`,
					owner`UPDATE "user" SET email = ${OWNER} WHERE id = 'owner-user'`,
				],
			] as const) {
				await change;
				assert.equal(await why(await testSend(app, me), 409), reason);
				await back;
			}
			assert.equal(server.heard.length, 0, "not even connected");
			assert.deepEqual(await audited(), before);

			await owner`UPDATE "user" SET name = ${"<b>Ann\r\nBcc: x@mail.test"} WHERE id = 'owner-user'`;
			assert.deepEqual(await json(await expect(await testSend(app, me), 200)), {
				sent: true,
			});
			await owner`UPDATE "user" SET name = 'Owner' WHERE id = 'owner-user'`;
			assert.deepEqual(
				server.heard.filter((line) => line.includes("RCPT")),
				[`plain RCPT TO:<${OWNER}>`],
			);
			assert.ok(
				server.mails[0].includes("Hello <b>Ann Bcc: x@mail.test,"),
				server.mails[0],
			);
			assert.ok(server.mails[0].includes("Hello &#60;b&#62;Ann Bcc:"));
			assert.deepEqual((await audited()).slice(before.length), [
				{
					actor: "user:owner-user",
					subject: "platform",
					detail: { sent: true },
				},
			]);

			// What was refused before did not count; a failed one does.
			for (let i = 0; i < 4; i++) await expect(await testSend(app, me), 200);
			const sixth = await testSend(app, me);
			const wait = Number(sixth.headers.get("retry-after"));
			assert.ok(wait > 3500 && wait <= 3600, `an hour, not ${wait} s`);
			assert.equal(await why(sixth, 429), "mail_test_limited");
			assert.equal(server.mails.length, 5);
		});
	});

	await scenario(
		"slow-test-sends-leave-other-people-their-places",
		async () => {
			const server = await mailServer({ instead: () => {} });
			await owner`UPDATE member SET role = 'owner' WHERE "userId" = 'bob'`;
			const strangers = new AbortController();
			try {
				await using(loopback(server.port), async (app) => {
					// Two owners at once, as often as one session may: every place that
					// people have, if each could wait for the mail server.
					const bob = as({ cookie: await cookie("bob") });
					const answers: Response[] = [];
					const asked = Array.from({ length: 8 }, async (_, i) => {
						answers.push(await testSend(app, i % 2 ? me : bob));
					});
					for (let i = 0; i < 100 && answers.length < 7; i++)
						await Bun.sleep(20);
					const flood = Array.from({ length: 24 }, () =>
						app
							.handler(
								new Request(`${origin}/v1/sign-in`, {
									method: "POST",
									headers: { origin },
									body: new ReadableStream({ start() {} }),
									duplex: "half",
									signal: strangers.signal,
								} as RequestInit),
							)
							.catch(() => {}),
					);
					await Bun.sleep(100);
					const get = async (cookie: string) =>
						(
							await app.handler(
								new Request(`${origin}/v1/settings`, {
									headers: { cookie, "sec-fetch-site": "same-origin" },
								}),
							)
						).status;
					assert.equal(await get(""), 429, "strangers have no place left");
					assert.equal(await get(await cookie("alice")), 403, "alice has one");
					assert.equal(server.sockets.size, 1, "one waits");
					for (const answer of answers) {
						assert.equal(answer.headers.get("retry-after"), "20");
						assert.equal(await why(answer, 429), "mail_test_busy");
					}
					assert.equal(answers.length, 7);
					strangers.abort();
					server.hangUp();
					await Promise.all([...asked, ...flood]);
					assert.deepEqual(await json(await expect(answers[7], 502)), {
						error: "mail_failed",
						code: "connection",
						smtp_status: null,
					});
					// And it is free again, also after a failure.
					const next = testSend(app, me);
					for (let i = 0; i < 100 && !server.sockets.size; i++)
						await Bun.sleep(20);
					server.hangUp();
					assert.equal(await why(await next, 502), "mail_failed");
				});
			} finally {
				strangers.abort();
				await owner`UPDATE member SET role = 'member' WHERE "userId" = 'bob'`;
			}
		},
		15_000,
	);

	await scenario(
		"in-production-a-failure-says-a-code-and-nothing-else",
		async () => {
			const words = `for ${OWNER} with ${PASSWORD}`;
			const server = await mailServer({
				tls: good,
				says: { RCPT: `550 5.1.1 nobody here ${words}` },
			});
			const child = Bun.spawn(
				[process.execPath, `${import.meta.dir}/main.ts`],
				{
					env: {
						PATH: process.env.PATH,
						...env,
						NODE_ENV: "production",
						STELLARC_AUTH_PORT: "0",
						STELLARC_AUTH_SMTP_URL: `smtps://${LOGIN}@localhost:${server.port}`,
						STELLARC_AUTH_MAIL_FROM: FROM,
						NODE_EXTRA_CA_CERTS: join(dir, "authority.pem"),
					},
					stdout: "pipe",
					stderr: "pipe",
				},
			);
			let said = "";
			const listen = async (stream: ReadableStream<Uint8Array>) => {
				for await (const chunk of stream)
					said += new TextDecoder().decode(chunk);
			};
			const logs = [listen(child.stdout), listen(child.stderr)];
			const replies: string[] = [];
			const before = (await audited()).length;
			try {
				let port: string | undefined;
				for (let i = 0; i < 300 && !port; i++) {
					await Bun.sleep(20);
					port = /127\.0\.0\.1:(\d+)/.exec(said)?.[1];
				}
				assert.ok(port, `not started: ${said}`);
				const app = {
					handler: async (request: Request) => {
						const headers = new Headers(request.headers);
						headers.set("host", new URL(origin).host);
						return fetch(`http://127.0.0.1:${port}/v1/mail/test`, {
							method: "POST",
							headers,
							body: await request.text(),
						});
					},
				};
				const ask = async (status: number) =>
					replies.push(
						await (await expect(await testSend(app, me), status)).text(),
					);
				await ask(502);
				server.says.RCPT = "250 ok";
				server.says.AUTH = `535 5.7.8 no login ${words}`;
				await ask(502);
				server.says.AUTH = `99999999999 ${words}`;
				await ask(502);
				server.says.AUTH = "235 in";
				await ask(200);
			} finally {
				child.kill();
				await child.exited;
			}
			await Promise.all(logs);
			const failure = (code: string, smtp_status: number | null) => ({
				code,
				smtp_status,
			});
			const failures = [
				failure("refused", 550),
				failure("login", 535),
				failure("login", null),
			];
			assert.deepEqual(
				replies.map((reply) => JSON.parse(reply)),
				[
					...failures.map((why) => ({ error: "mail_failed", ...why })),
					{ sent: true },
				],
			);
			const recorded = (await audited()).slice(before);
			assert.deepEqual(
				recorded.map(({ detail }) => detail),
				[...failures.map((why) => ({ sent: false, ...why })), { sent: true }],
			);
			for (const text of [said, ...replies, JSON.stringify(recorded)])
				for (const secret of [
					OWNER,
					FROM,
					PASSWORD,
					LOGIN,
					CREDENTIALS,
					"5.1.1",
					"5.7.8",
				])
					assert.ok(!text.includes(secret), text);
			assert.equal(server.mails.length, 1);
		},
		20_000,
	);

	assert.equal(
		await rows(
			owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind = 'manage.deny' AND subject = '/v1/mail/test'`,
		),
		6,
		"every 401 and 403 is recorded",
	);
	for (const close of closing) close();
	rmSync(dir, { recursive: true });
});
