import { expect, test } from "vitest";
import { kernelIssuer } from "../../packages/domain/src/authz";

const ORIGIN = "https://auth.test";
const part = (value: object) =>
	Buffer.from(JSON.stringify(value)).toString("base64url");
const MACHINE = `${part({ alg: "none" })}.${part({ exp: Math.floor(Date.now() / 1000) + 600 })}.x`;
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** An issuer that answers each question when told to. A key names its person. */
function fixture() {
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
		},
		async (input, init) => {
			const path = new URL(String(input)).pathname;
			const machine = String(init?.body).includes("client_credentials");
			if (machine) return Response.json({ access_token: MACHINE });
			counts[path] = (counts[path] ?? 0) + 1;
			const { session, org } = path.startsWith("/v1/")
				? JSON.parse(String(init?.body))
				: {};
			const usual = () =>
				path === "/v1/sessions/end"
					? Response.json({ ended: "all" })
					: path === "/api/auth/jwks"
						? Response.json({ keys: [] })
						: Response.json({
								subject: session,
								name: session,
								email: session,
								orgs: [],
								org,
								permissions: ["kernel:shape:read"],
								expires_at: Math.floor(Date.now() / 1000) + 600,
							});
			if (!hold) return usual();
			const { promise, resolve, reject } = Promise.withResolvers<Response>();
			init?.signal?.addEventListener("abort", () =>
				reject(init.signal?.reason),
			);
			held.push({ path, answer: (response) => resolve(response ?? usual()) });
			return promise;
		},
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

test("an outage empties the line, and nobody joins it until it is over", async () => {
	const { read, held } = fixture();
	const people = Array.from({ length: 20 }, (_, i) => read(`p${i}`));
	await wait(20);
	const down = () => new Response(null, { status: 500 });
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
