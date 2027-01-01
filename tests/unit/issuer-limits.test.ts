import { afterEach, expect, test } from "vitest";
import { kernelIssuer } from "../../packages/domain/src/authz";

const ORIGIN = "https://auth.test";
const part = (value: object) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
const instance = `inst_${"0a".repeat(16)}`;
const MACHINE = `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + 600, instance })}.x`;
/** The clock of whoever asks. Its timers go on as they are, as if they were late. */
const realNow = Date.now;
const later = (ms: number) => {
	const now = Date.now;
	Date.now = () => now() + ms;
};
afterEach(() => {
	Date.now = realNow;
});
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An issuer that answers each question when told to. A key names its person:
 * `ann`, or `ann/2` for another key of hers. */
function fixture(
	options?: Parameters<typeof kernelIssuer>[2],
	ownToken = async () => Response.json({ access_token: MACHINE }),
) {
	const held: { path: string; answer: (response?: Response) => void }[] = [];
	const counts: Record<string, number> = {};
	let hold = true;
	const issuer = kernelIssuer(
		{
			app: "kernel",
			origin: ORIGIN,
			audience: "https://kernel.test",
			clientId: "client",
			clientSecret: "secret",
			instance,
		},
		async (input, init) => {
			const path = new URL(String(input)).pathname;
			const machine = String(init?.body).includes("client_credentials");
			if (machine) return ownToken();
			counts[path] = (counts[path] ?? 0) + 1;
			const { session, org } = path.startsWith("/v1/")
				? JSON.parse(String(init?.body))
				: {};
			const subject = String(session).split("/")[0];
			const usual = () =>
				path === "/v1/sessions/end"
					? Response.json({ ended: "all" })
					: path === "/api/auth/jwks"
						? Response.json({ keys: [] })
						: Response.json({
								subject,
								name: subject,
								email: subject,
								orgs: [],
								org,
								permissions: ["kernel:shape:read"],
								expires_at: Math.floor(Date.now() / 1000) + 600,
								instance,
							});
			if (!hold) return usual();
			const { promise, resolve, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () =>
				reject(init.signal?.reason),
			);
			held.push({ path, answer: (response) => resolve(response ?? usual()) });
			return promise;
		},
		options,
	);
	return {
		issuer,
		counts,
		held,
		release: () => {
			hold = false;
			for (const { answer } of held.splice(0)) answer();
		},
		read: (person: string, org = "acme", signal?: AbortSignal) =>
			issuer
				.admitSession({ key: person, subject: person }, org, signal)
				.then(({ failure }) => failure?.status ?? 200),
	};
}
const DECISION = "/v1/decisions/authorization";

test("eight ask at once, sixty-four wait in line, and a full line is not an outage", async () => {
	const { read, held, counts, release } = fixture();
	const people = Array.from({ length: 72 }, (_, i) => read(`p${i}`));
	await wait(20);
	expect(held).toHaveLength(8);
	for (let i = 0; i < 5; i++) expect(await read(`late${i}`)).toBe(503);
	// One answer lets one more in, in order.
	held.shift()?.answer();
	await wait(20);
	expect(counts[DECISION]).toBe(9);
	release();
	expect(new Set(await Promise.all(people))).toEqual(new Set([200]));
	expect(await read("late0")).toBe(200);
});

test("one person has two places, in the line or not, and leaving gives them back", async () => {
	const { read, held, issuer, release } = fixture();
	const greedy = [read("ann", "one"), read("ann", "two")];
	expect(await read("ann", "three")).toBe(503);
	await expect(
		issuer.person({ key: "ann", subject: "ann" }),
	).rejects.toMatchObject({ status: 503 });
	const others = Array.from({ length: 6 }, (_, i) => read(`p${i}`));
	const left = new AbortController();
	const queued = ["one", "two"].map((org) => read("bob", org, left.signal));
	await wait(20);
	expect(held).toHaveLength(8);
	expect(await read("bob", "three")).toBe(503);
	left.abort();
	await Promise.all(queued);
	const back = read("bob", "three");
	await wait(20);
	release();
	expect(await Promise.all([...greedy, ...others, back])).toEqual(
		Array(9).fill(200),
	);
});

test("strangers' sign-ins and made-up tokens take no place of people signed in", async () => {
	const { read, held, counts, issuer, release } = fixture();
	const signIn = () =>
		issuer.openSession("code", "verifier", "https://kernel.test/cb").then(
			() => 200,
			(error) => error.status,
		);
	const strangers = Array.from({ length: 4 }, signIn);
	expect(await signIn()).toBe(503);
	expect(counts["/api/auth/oauth2/token"]).toBe(4);
	const header = part({ alg: "EdDSA", kid: "x" });
	const forged = Array.from({ length: 80 }, () =>
		issuer.admit(`${header}.e30.x`, "acme"),
	);
	const people = Array.from({ length: 8 }, (_, i) => read(`p${i}`));
	await wait(20);
	expect(held.filter(({ path }) => path === DECISION)).toHaveLength(8);
	release();
	expect(new Set(await Promise.all(people))).toEqual(new Set([200]));
	await Promise.all([...strangers, ...forged]);
});

test("a made-up token takes neither a place nor a question of the person it names", async () => {
	// The Gateway's limits: no line, so a wait for the keys is a question too.
	const { read, issuer, release } = fixture({
		limits: { atOnce: 4, queued: 0, perPerson: 2 },
	});
	const named: string[] = [];
	const token = `${part({ alg: "EdDSA", kid: "x" })}.${part({ sub: "ann" })}.x`;
	const admit = () =>
		issuer.admit(token, "acme", undefined, (who) => void named.push(who));
	const forged = [admit(), admit()];
	expect((await admit()).failure?.status).toBe(503);
	const ann = [read("ann", "one"), read("ann", "two")];
	await wait(20);
	release();
	expect(await Promise.all(ann)).toEqual([200, 200]);
	for (const { failure } of await Promise.all(forged))
		expect(failure?.status).toBe(401);
	expect(named).toEqual([]);
});

test("one person's questions and waits for the keys together leave room for others", async () => {
	const { read, issuer, held, release } = fixture({
		limits: { atOnce: 4, queued: 0, perPerson: 2 },
	});
	const ann = [read("ann", "one"), read("ann", "two")];
	await wait(20);
	expect(held).toHaveLength(2);
	const token = `${part({ alg: "EdDSA", kid: "x" })}.${part({ sub: "ann" })}.x`;
	const waits = [issuer.admit(token, "acme"), issuer.admit(token, "acme")];
	const others = [read("bob"), read("cat")];
	await wait(20);
	release();
	expect(await Promise.all([...ann, ...others])).toEqual([200, 200, 200, 200]);
	for (const { failure } of await Promise.all(waits))
		expect(failure?.status).toBe(503);
});

test("an outage empties the line, and nobody joins it until it is over", async () => {
	const { read, held } = fixture();
	const people = Array.from({ length: 20 }, (_, i) => read(`p${i}`));
	await wait(20);
	for (const { answer } of held.splice(0, 3)) answer(down());
	const began = performance.now();
	expect(new Set(await Promise.all(people.slice(8)))).toEqual(new Set([503]));
	expect(await read("late")).toBe(503);
	expect(performance.now() - began).toBeLessThan(500);
	for (const { answer } of held.splice(0)) answer(down());
});

test("a wait that is too long is refused, but is no outage", async () => {
	const { read, held, release } = fixture();
	const people = Array.from({ length: 24 }, (_, i) => read(`p${i}`));
	const answer = () => {
		for (const { answer } of held.splice(0)) answer();
	};
	await wait(2300);
	answer();
	await wait(2000);
	// The last eight have been refused by now, and others still get in line.
	const after = read("after");
	await wait(100);
	answer();
	await wait(20);
	answer();
	expect(await after).toBe(200);
	expect(await Promise.all(people.slice(0, 16))).toEqual(Array(16).fill(200));
	expect(new Set(await Promise.all(people.slice(16)))).toEqual(new Set([503]));
	release();
	expect(await read("late")).toBe(200);
}, 15000);

test("asking twice at once is one question", async () => {
	const { issuer, counts, release } = fixture();
	const ann = { key: "ann", subject: "ann" };
	const who = Array.from({ length: 5 }, () => issuer.person(ann));
	await wait(20);
	expect(counts["/v1/decisions/orgs"]).toBe(1);
	const ends = Array.from({ length: 5 }, () => issuer.endSession(ann));
	await wait(20);
	expect(counts["/v1/sessions/end"]).toBe(1);
	release();
	expect(await Promise.all(ends)).toEqual(Array(5).fill("all"));
	await Promise.allSettled(who);
});

test("one person's sign-outs go one at a time, past a failure, and hold up nobody else", async () => {
	const { issuer, counts, held, release } = fixture();
	const end = (key: string) =>
		issuer
			.endSession({ key, subject: key.split("/")[0] })
			.catch(() => "failed");
	const ends = Array.from({ length: 5 }, (_, i) => end(`ann/${i}`));
	await wait(20);
	expect(counts["/v1/sessions/end"]).toBe(1);
	const other = end("bob");
	await wait(20);
	expect(counts["/v1/sessions/end"]).toBe(2);
	held.shift()?.answer(new Response(null, { status: 500 }));
	await wait(20);
	expect(counts["/v1/sessions/end"]).toBe(3);
	release();
	expect(await Promise.all([...ends, other])).toEqual([
		"failed",
		...Array(5).fill("all"),
	]);
	// Signed out already: nothing to ask. The one that failed can try again.
	expect(await end("ann/1")).toBe("already");
	expect(counts["/v1/sessions/end"]).toBe(6);
	expect(await end("ann/0")).toBe("all");
});

test("after signing out everywhere, nobody gets an earlier answer to who they are", async () => {
	const { issuer, counts, held } = fixture();
	const who = () =>
		issuer.person({ key: "ann/2", subject: "ann" }).then(
			() => 200,
			(error) => error.status,
		);
	const before = who();
	await wait(20);
	const [question] = held.splice(0);
	const end = issuer.endSession({ key: "ann/1", subject: "ann" });
	await wait(20);
	held.shift()?.answer();
	expect(await end).toBe("all");
	const after = who();
	question.answer();
	await wait(20);
	expect(counts["/v1/decisions/orgs"]).toBe(2);
	held
		.shift()
		?.answer(Response.json({ error: "invalid_session" }, { status: 403 }));
	expect(await Promise.all([before, after])).toEqual([401, 401]);
});

test("a closed tab gives back its place in the line", async () => {
	const { issuer, read, release } = fixture();
	const others = Array.from({ length: 8 }, (_, i) => read(`p${i}`));
	const left = new AbortController();
	const who = issuer
		.person({ key: "ann", subject: "ann" }, left.signal)
		.catch(() => {});
	await wait(20);
	left.abort();
	await who;
	const reads = [read("ann", "one"), read("ann", "two")];
	release();
	expect(await Promise.all(reads)).toEqual([200, 200]);
	await Promise.all(others);
});

/** What another installation at the address says. */
const another = () => Response.json({ instance: `inst_${"0b".repeat(16)}` });

test("a late answer from before another issuer's is no sign that the right one is back", async () => {
	const { read, held, counts, release } = fixture();
	const people = Array.from({ length: 4 }, (_, i) => read(`p${i}`));
	await wait(20);
	const [first, second, late, third] = held.splice(0);
	first.answer(another());
	second.answer(another());
	await wait(20);
	late.answer();
	await wait(20);
	third.answer(another());
	await wait(20);
	// Three in a row, so nobody is asked for now.
	const before = counts[DECISION];
	const next = read("next");
	await wait(20);
	expect(counts[DECISION]).toBe(before);
	release();
	expect(await next).toBe(503);
	await Promise.all(people);
});

test("who waited in line while another issuer answered is asked about once", async () => {
	const { read, held, counts, release } = fixture({
		limits: { atOnce: 1, queued: 1, perPerson: 1 },
	});
	const people = [read("ann"), read("bob")];
	await wait(20);
	expect(counts[DECISION]).toBe(1);
	held.shift()?.answer(another());
	await wait(20);
	release();
	expect(await Promise.all(people)).toEqual([503, 200]);
	expect(counts[DECISION]).toBe(2);
});

test("who is asked about again gets what is left of the four seconds, not four more", async () => {
	const { read, issuer, held } = fixture();
	const began = performance.now();
	const took = async (answer: Promise<number>) => {
		expect(await answer).toBe(503);
		return performance.now() - began;
	};
	const waits = [
		took(read("ann")),
		took(
			issuer.person({ key: "bob", subject: "bob" }).then(
				() => 200,
				(error) => error.status,
			),
		),
	];
	const other = read("cat");
	await wait(20);
	const [ann, bob, cat] = held.splice(0);
	cat.answer(another());
	expect(await other).toBe(503);
	await wait(2500);
	ann.answer();
	bob.answer();
	await wait(20);
	expect(held).toHaveLength(2);
	for (const ms of await Promise.all(waits)) {
		expect(ms).toBeGreaterThan(3800);
		expect(ms).toBeLessThan(4600);
	}
}, 15000);

/** The App's own token, which arrives when told to. */
const own = (seconds = 600) =>
	Response.json({
		access_token: `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + seconds, instance })}.x`,
	});
const down = () => new Response(null, { status: 500 });
function slowToken(options?: Parameters<typeof kernelIssuer>[2]) {
	const arrived: ((response: Response) => void)[] = [];
	const it = fixture(
		options,
		() => new Promise((resolve) => arrived.push(resolve)),
	);
	/** One failure at the breaker, if `n` people who wait together are one. */
	const strike = async (n = 1) => {
		const asked = arrived.length;
		const people = Array.from({ length: n }, (_, i) => it.read(`s${i}`));
		await wait(20);
		expect(arrived).toHaveLength(asked + 1);
		arrived[asked](down());
		expect(await Promise.all(people)).toEqual(Array(n).fill(503));
	};
	/** Whether the breaker is open: nothing is asked then. */
	const open = async () => {
		const asked = arrived.length;
		const answer = it.read("probe");
		await wait(20);
		if (arrived.length === asked) return (await answer) === 503;
		it.release();
		arrived[asked](own());
		expect(await answer).toBe(200);
		return false;
	};
	return { ...it, arrived, strike, open };
}
const GATEWAY = { limits: { atOnce: 4, queued: 0, perPerson: 2 } };

test("nothing goes out with an own token when another issuer answers right behind it", async () => {
	const { read, held, counts, release, arrived } = slowToken();
	const cat = read("cat");
	await wait(20);
	// Too short to be kept, so the next one needs another.
	arrived[0](own(20));
	await wait(20);
	const ann = read("ann");
	await wait(20);
	expect(arrived).toHaveLength(2);
	arrived[1](own());
	held.shift()?.answer(another());
	expect(await cat).toBe(503);
	await wait(20);
	expect(counts[DECISION]).toBe(1);
	// Ann's question goes out with a new one.
	expect(arrived).toHaveLength(3);
	release();
	arrived[2](own());
	expect(await ann).toBe(200);
});

test("nobody joins a token from before another issuer answered, and it is not kept", async () => {
	const { read, held, counts, release, arrived } = slowToken();
	const cat = read("cat");
	await wait(20);
	arrived[0](own(20));
	await wait(20);
	const ann = read("ann");
	await wait(20);
	held.shift()?.answer(another());
	expect(await cat).toBe(503);
	const bob = read("bob");
	await wait(20);
	expect(arrived).toHaveLength(3);
	release();
	arrived[1](own());
	await wait(20);
	// Ann goes on with the one that bob waits for, and so does who comes now.
	const dan = read("dan");
	await wait(20);
	expect(arrived).toHaveLength(3);
	expect(counts[DECISION]).toBe(1);
	arrived[2](own());
	expect(await Promise.all([ann, bob, dan])).toEqual([200, 200, 200]);
	expect(await read("eve")).toBe(200);
	expect(arrived).toHaveLength(3);
});

test("forty who leave while the own token is slow are one request, and hold no place", async () => {
	for (const options of [undefined, GATEWAY])
		for (const meanwhile of [true, false]) {
			const { read, release, arrived } = slowToken(options);
			release();
			const leaving = new AbortController();
			const people = Array.from({ length: 40 }, (_, i) =>
				read(`p${i}`, "acme", leaving.signal),
			);
			await wait(50);
			leaving.abort();
			expect(await Promise.all(people)).toEqual(Array(40).fill(503));
			await wait(5);
			// Its token is for whoever comes now, or later.
			const next = meanwhile && read("next");
			await wait(20);
			expect(arrived).toHaveLength(1);
			arrived[0](own());
			await wait(20);
			expect(await (next || read("next"))).toBe(200);
			expect(await read("later")).toBe(200);
			expect(arrived).toHaveLength(1);
		}
});

test("whoever needed the own token first may leave, and the others still get it", async () => {
	const { read, release, arrived } = slowToken();
	release();
	const leaving = new AbortController();
	const ann = read("ann", "acme", leaving.signal);
	const bob = read("bob");
	await wait(20);
	leaving.abort();
	expect(await ann).toBe(503);
	expect(arrived).toHaveLength(1);
	arrived[0](own());
	expect(await bob).toBe(200);
});

const refuseToken = () =>
	Response.json(
		{ error: "client_credentials_token_required" },
		{ status: 401 },
	);

test("a shared wait for the own token ends at each one's own four seconds", async () => {
	const run = async (last: () => Response) => {
		const it = slowToken({ limits: { atOnce: 2, queued: 0, perPerson: 2 } });
		const { read, held, arrived, issuer } = it;
		const began = performance.now();
		const signIn = issuer
			.openSession("code", "verifier", "https://k.test")
			.then(
				() => 200,
				(error) => error.status,
			);
		const ann = read("ann");
		await wait(20);
		arrived[0](own());
		await wait(2500);
		const [code, question] = held.splice(0);
		question.answer(refuseToken());
		await wait(20);
		code.answer(Response.json({ access_token: "x" }));
		const bob = read("bob");
		await wait(20);
		expect(arrived).toHaveLength(2);
		expect(await Promise.all([ann, signIn])).toEqual([503, 503]);
		expect(performance.now() - began).toBeGreaterThan(3800);
		expect(performance.now() - began).toBeLessThan(4600);
		// Her place is free, and the fetch goes on.
		const cat = read("cat");
		await wait(300);
		expect(arrived).toHaveLength(2);
		it.release();
		arrived[1](last());
		return { ...it, answers: await Promise.all([bob, cat]) };
	};
	const [good, bad] = await Promise.all([run(own), run(down)]);
	expect(good.answers).toEqual([200, 200]);
	expect(bad.answers).toEqual([503, 503]);
	// Her end and theirs were one fetch.
	await bad.strike();
	expect(await bad.open()).toBe(false);
}, 15000);

test("a fetch of the own token that hangs ends after three seconds, and the next one is new", async () => {
	const { read, release, arrived } = slowToken();
	release();
	const began = performance.now();
	expect(await read("ann")).toBe(503);
	expect(performance.now() - began).toBeGreaterThan(2800);
	expect(performance.now() - began).toBeLessThan(3600);
	await wait(3500 - (performance.now() - began));
	const next = read("next");
	await wait(20);
	expect(arrived).toHaveLength(2);
	arrived[1](own());
	expect(await next).toBe(200);
}, 15000);

test("an own token that is refused is fetched once more, whoever hears of it and when", async () => {
	const { read, held, release, counts, arrived } = slowToken();
	const people = Array.from({ length: 5 }, (_, i) => read(`p${i}`));
	await wait(20);
	arrived[0](own());
	await wait(20);
	const late = held.pop();
	for (const { answer } of held.splice(0)) answer(refuseToken());
	await wait(20);
	expect(arrived).toHaveLength(2);
	arrived[1](own(700));
	await wait(20);
	expect(counts[DECISION]).toBe(9);
	// The last refusal is of the old one, and says nothing of the new one.
	late?.answer(refuseToken());
	await wait(20);
	release();
	expect(await Promise.all(people)).toEqual(Array(5).fill(200));
	expect(await read("next")).toBe(200);
	expect(arrived).toHaveLength(2);
});

test("a failed fetch of the own token is one failure, however many decisions waited", async () => {
	const two = slowToken();
	for (let i = 0; i < 2; i++) await two.strike(6);
	expect(await two.open()).toBe(false);
	const three = slowToken();
	for (let i = 0; i < 3; i++) await three.strike(6);
	expect(await three.open()).toBe(true);
	// With the token there, each decision is its own again.
	const good = slowToken();
	const people = Array.from({ length: 3 }, (_, i) => good.read(`p${i}`));
	await wait(20);
	good.arrived[0](own());
	await wait(20);
	for (const { answer } of good.held.splice(0)) answer(down());
	expect(await Promise.all(people)).toEqual([503, 503, 503]);
	expect(await good.read("probe")).toBe(503);
	expect(good.held).toHaveLength(0);
	// A sign-in's says nothing, as before: anyone can start one.
	const strangers = slowToken();
	for (let i = 0; i < 3; i++) {
		const signIn = strangers.issuer
			.openSession("code", "verifier", "https://k.test")
			.catch((error) => error.status);
		await wait(20);
		strangers.held.shift()?.answer(Response.json({ access_token: "x" }));
		await wait(20);
		strangers.arrived[i](down());
		expect(await signIn).toBe(503);
	}
	expect(await strangers.open()).toBe(false);
});

test("nobody joins a fetch of the own token that should have ended, and its end changes nothing", async () => {
	const { read, counts, release, arrived } = slowToken();
	const ann = read("ann");
	await wait(20);
	// Its timer never came.
	later(3500);
	const bob = read("bob");
	await wait(20);
	expect(arrived).toHaveLength(2);
	arrived[0](own());
	await wait(20);
	// Whoever comes now waits for the new one, and nothing went out with the old.
	const cat = read("cat");
	await wait(20);
	expect(arrived).toHaveLength(2);
	expect(counts[DECISION]).toBeUndefined();
	release();
	arrived[1](own());
	expect(await Promise.all([ann, bob, cat])).toEqual([503, 200, 200]);
	expect(await read("dan")).toBe(200);
	expect(arrived).toHaveLength(2);
});

test("whoever has no time left fetches no own token", async () => {
	const { read, held, arrived } = slowToken();
	const [ann, cat] = [read("ann"), read("cat")];
	await wait(20);
	arrived[0](own());
	await wait(20);
	const [hers, other] = held.splice(0);
	later(2500);
	hers.answer(refuseToken());
	await wait(20);
	expect(arrived).toHaveLength(2);
	other.answer(another());
	expect(await cat).toBe(503);
	// Hers is from before that, and her time is over when it comes.
	later(1600);
	arrived[1](own());
	expect(await ann).toBe(503);
	expect(arrived).toHaveLength(2);
});

test("a fetch of the own token that brings another issuer's is one failure, whoever gave up before", async () => {
	const theirs = () =>
		Response.json({
			access_token: `${part({ alg: "none" })}.${part({ instance: `inst_${"0b".repeat(16)}` })}.x`,
		});
	const run = async (early: boolean, more: number) => {
		const it = slowToken();
		const ann = it.read("ann");
		await wait(20);
		it.arrived[0](own());
		await wait(2500);
		// Her second fetch, which goes on when her four seconds are over.
		it.held.shift()?.answer(refuseToken());
		await wait(20);
		expect(it.arrived).toHaveLength(2);
		if (early) expect(await ann).toBe(503);
		it.arrived[1](theirs());
		expect(await ann).toBe(503);
		await wait(20);
		for (let i = 0; i < more; i++) await it.strike();
		expect(await it.open()).toBe(more === 2);
	};
	// Exactly one: the third opens it.
	await Promise.all([run(true, 1), run(true, 2), run(false, 1), run(false, 2)]);
}, 15000);

test("in its last thirty seconds the own token is used until the next one is there", async () => {
	const { read, held, counts, release, arrived } = slowToken();
	/** A question that is asked and answered right away. */
	const asked = async (person: string, response?: Response) => {
		const answer = read(person);
		await wait(20);
		expect(held).toHaveLength(1);
		held.shift()?.answer(response);
		return answer;
	};
	const first = read("p0");
	await wait(20);
	arrived[0](own());
	await wait(20);
	held.shift()?.answer();
	expect(await first).toBe(200);
	later(565_000);
	expect(await asked("p1")).toBe(200);
	expect(arrived).toHaveLength(1);
	// The next one hangs, and then it fails. Nobody waited, so it is no failure:
	// it would be the third.
	later(10_000);
	expect(await asked("p2", down())).toBe(503);
	expect(await asked("p3", down())).toBe(503);
	expect(arrived).toHaveLength(2);
	arrived[1](down());
	await wait(20);
	// Not again at once, but after three seconds.
	expect(await asked("p4")).toBe(200);
	expect(arrived).toHaveLength(2);
	later(3500);
	expect(await asked("p5")).toBe(200);
	expect(arrived).toHaveLength(3);
	// Four seconds are too few for a call: now they wait.
	later(17_500);
	const [p6, p7] = [read("p6"), read("p7")];
	await wait(20);
	expect(arrived).toHaveLength(4);
	expect(held).toHaveLength(0);
	release();
	arrived[3](own());
	expect(await Promise.all([p6, p7])).toEqual([200, 200]);
	expect(await read("p8")).toBe(200);
	expect(arrived).toHaveLength(4);
	expect(counts[DECISION]).toBe(9);
});

test("nor is it used then once it was refused, or another issuer answered", async () => {
	for (const [answer, status, fetches] of [
		[refuseToken, 200, 2],
		// Nobody joins the fetch from before that.
		[another, 503, 3],
	] as const) {
		const { read, held, counts, release, arrived } = slowToken();
		const first = read("p0");
		await wait(20);
		arrived[0](own());
		await wait(20);
		held.shift()?.answer();
		expect(await first).toBe(200);
		later(575_000);
		const ann = read("ann");
		await wait(20);
		expect(arrived).toHaveLength(2);
		held.shift()?.answer(answer());
		await wait(20);
		const bob = read("bob");
		await wait(20);
		expect(counts[DECISION]).toBe(2);
		expect(arrived).toHaveLength(fetches);
		release();
		arrived[fetches - 1](own());
		expect(await Promise.all([ann, bob])).toEqual([status, 200]);
		Date.now = realNow;
	}
});

test("the pause after a failed fetch holds back nobody who needs an own token", async () => {
	for (const answer of [refuseToken, another, undefined]) {
		const { read, held, counts, release, arrived } = slowToken();
		const first = read("p0");
		await wait(20);
		arrived[0](own());
		await wait(20);
		held.shift()?.answer();
		expect(await first).toBe(200);
		later(answer ? 575_000 : 592_600);
		const ann = read("ann");
		await wait(20);
		arrived[1](down());
		await wait(20);
		held.shift()?.answer(answer?.());
		// Or it is too old to be used any longer.
		if (!answer) later(2500);
		await wait(20);
		const bob = read("bob");
		await wait(20);
		expect(arrived).toHaveLength(3);
		expect(counts[DECISION]).toBe(2);
		release();
		arrived[2](own());
		expect(await bob).toBe(200);
		expect(await ann).toBe(answer === another ? 503 : 200);
		Date.now = realNow;
	}
});

test("a key that is replaced at once costs no answer, though the next own token was signed with it too", async () => {
	const { read, held, counts, release, arrived } = slowToken();
	const first = read("p0");
	await wait(20);
	arrived[0](own());
	await wait(20);
	held.shift()?.answer();
	expect(await first).toBe(200);
	later(575_000);
	const ann = read("ann");
	await wait(20);
	arrived[1](own(700));
	await wait(20);
	for (const sent of [2, 3]) {
		expect(counts[DECISION]).toBe(sent);
		held.shift()?.answer(refuseToken());
		await wait(20);
	}
	expect(arrived).toHaveLength(3);
	release();
	arrived[2](own(800));
	expect(await ann).toBe(200);
	expect(await read("bob")).toBe(200);
	expect(arrived).toHaveLength(3);
});

test("an own token that is always refused is three requests for a question, and never kept", async () => {
	const { read, held, counts, arrived } = slowToken();
	for (const asked of [0, 3]) {
		const ann = read("ann");
		await wait(20);
		for (let i = 0; i < 3; i++) {
			expect(arrived).toHaveLength(asked + i + 1);
			arrived[asked + i](own(600 + asked + i));
			await wait(20);
			held.shift()?.answer(refuseToken());
			await wait(20);
		}
		expect(await ann).toBe(503);
		expect(arrived).toHaveLength(asked + 3);
		expect(counts[DECISION]).toBe(asked + 3);
	}
});

test("an own token that is refused at the last moment is not kept either", async () => {
	const { read, held, release, arrived } = slowToken();
	const ann = read("ann");
	await wait(20);
	arrived[0](own());
	await wait(20);
	// Her time ends while the refusal is read.
	const { json } = Response.prototype;
	Response.prototype.json = function () {
		Response.prototype.json = json;
		later(4100);
		return json.call(this);
	};
	held.shift()?.answer(refuseToken());
	expect(await ann).toBe(503);
	const bob = read("bob");
	await wait(20);
	expect(arrived).toHaveLength(2);
	release();
	arrived[1](own());
	expect(await bob).toBe(200);
});

test("names wait for the same own token as decisions, and stop none", async () => {
	for (const options of [undefined, GATEWAY]) {
		const it = slowToken(options);
		const names = (key: string, signal?: AbortSignal) =>
			it.issuer.principals({ key, subject: key }, "acme", {}, signal).then(
				() => 200,
				(error) => error.status,
			);
		const leaving = new AbortController();
		const asked = Array.from({ length: 40 }, (_, i) =>
			names(`n${i}`, leaving.signal),
		);
		await wait(20);
		const ann = it.read("ann");
		leaving.abort();
		expect(await Promise.all(asked)).toEqual(Array(40).fill(503));
		await wait(20);
		expect(it.arrived).toHaveLength(1);
		// It fails: one failure, for the decision alone.
		it.arrived[0](down());
		expect(await ann).toBe(503);
		const [bob, cat] = [names("bob"), it.read("cat")];
		await wait(20);
		expect(it.arrived).toHaveLength(2);
		it.arrived[1](down());
		expect(await Promise.all([bob, cat])).toEqual([503, 503]);
		expect(await it.open()).toBe(false);
	}
});

/** Everything asked about this person before now is asked again. */
const signedOut = async (
	{ issuer, held }: Pick<ReturnType<typeof fixture>, "issuer" | "held">,
	person: string,
) => {
	const end = issuer.endSession({ key: `${person}/other`, subject: person });
	await wait(20);
	held.pop()?.answer();
	expect(await end).toBe("all");
};

test("who has to wait in line to be asked about again gets no new four seconds either", async () => {
	const issuer = fixture({ limits: { atOnce: 1, queued: 2, perPerson: 1 } });
	const { read, held, counts } = issuer;
	const began = performance.now();
	const [ann, dan] = [read("ann"), read("dan")];
	await wait(2500);
	const [question] = held.splice(0);
	await signedOut(issuer, "ann");
	// Dan has the place now, and ann is behind him.
	question.answer();
	expect(await ann).toBe(503);
	expect(performance.now() - began).toBeGreaterThan(3800);
	expect(performance.now() - began).toBeLessThan(4600);
	expect(held).toHaveLength(1);
	held[0].answer();
	expect(await dan).toBe(200);
	await wait(20);
	expect(counts[DECISION]).toBe(2);
}, 15000);

test("nor who is asked about again together with somebody who came later", async () => {
	const issuer = fixture({ limits: { atOnce: 8, queued: 0, perPerson: 4 } });
	const { read, held, counts } = issuer;
	const who = () =>
		issuer.issuer.person({ key: "ann", subject: "ann" }).then(
			() => 200,
			(error) => error.status,
		);
	const began = performance.now();
	const first = [read("ann"), who()];
	await wait(2500);
	const [decision, person] = held.splice(0);
	await signedOut(issuer, "ann");
	// One is asked again before the later one comes, the other after.
	decision.answer();
	await wait(20);
	const later = [read("ann"), who()];
	await wait(20);
	person.answer();
	expect(await Promise.all(first)).toEqual([503, 503]);
	expect(performance.now() - began).toBeGreaterThan(3800);
	expect(performance.now() - began).toBeLessThan(4600);
	// The later ones still have their time, on the same questions.
	expect(held).toHaveLength(2);
	for (const { answer } of held) answer();
	expect(await Promise.all(later)).toEqual([200, 200]);
	expect(counts[DECISION]).toBe(2);
}, 15000);

test("too little time left to be asked about again is not the issuer failing", async () => {
	const issuer = fixture();
	const { read, held, release } = issuer;
	const names = ["ann", "bob", "cat"];
	const people = names.map((name) => read(name));
	await wait(2500);
	const questions = held.splice(0);
	for (const name of names) await signedOut(issuer, name);
	for (const { answer } of questions) answer();
	expect(await Promise.all(people)).toEqual([503, 503, 503]);
	release();
	expect(await read("dan")).toBe(200);
}, 15000);

test("nor when the timer that should end it is late", async () => {
	const asked = fixture();
	const queued = fixture({ limits: { atOnce: 1, queued: 2, perPerson: 1 } });
	const began = performance.now();
	const first = [
		asked.read("ann"),
		asked.issuer.person({ key: "ann", subject: "ann" }).then(
			() => 200,
			(error) => error.status,
		),
	];
	const [ann, dan] = [queued.read("ann"), queued.read("dan")];
	await wait(2500);
	for (const one of [asked, queued]) {
		const questions = one.held.splice(0);
		await signedOut(one, "ann");
		for (const { answer } of questions) answer();
	}
	await wait(3950 - (performance.now() - began));
	expect([asked.held.length, queued.held.length]).toEqual([2, 1]);
	// Nothing else runs meanwhile, and the answers come before the timers.
	while (performance.now() - began < 4100);
	for (const { answer } of [...asked.held, ...queued.held]) answer();
	expect(await Promise.all(first)).toEqual([503, 503]);
	expect(await ann).toBe(503);
	expect(await dan).toBe(200);
	await wait(20);
	expect(queued.counts[DECISION]).toBe(2);
}, 15000);
