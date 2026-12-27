import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import { Refused } from "./area";
import {
	aliceRole,
	authorize,
	call,
	callback,
	check,
	claims,
	code,
	cookie,
	decision,
	exchange,
	expect,
	failures,
	fixtureKinds,
	joinBeta,
	lockWaiters,
	machine,
	manifest,
	mint,
	origin,
	owner,
	roleName,
	rows,
	runtime,
	runtimeDsn,
	runtimeSql,
	scenario,
	secret,
	setCeiling,
	setRoleGrants,
	sqlState,
	start,
	who,
	withGateway,
} from "./check-harness";
import { fixtureRunGrants } from "./run-grant-fixture";

await check(async () => {
	const { apps, bootstrap } = await start();
	const { gateway, ownerCookie } = await withGateway();
	await joinBeta(bootstrap);
	const agentOwner = ownerCookie;
	const agentAlice = await cookie("alice");
	const agentBob = await cookie("bob");
	const newAgent = async (org: string, name: string) =>
		(await apps.createAgent(await who("owner-user"), org, { name })).id;

	// Disposable store only. Neither the issuer migration nor its HTTP router
	// knows about the assignment ledger.
	fixtureKinds.add("run.deny");
	for (const action of ["issue", "consume", "revoke"]) {
		fixtureKinds.add(`run.${action}`);
		await expect(await call("POST", `/v1/run-grants/${action}`), 404);
	}
	assert.equal(
		(await owner`SELECT to_regclass('fixture_run') AS ledger`)[0].ledger,
		null,
	);
	await owner.unsafe(`
		CREATE TABLE fixture_pair(source text, target text, PRIMARY KEY(source,target));
		CREATE TABLE fixture_run(
			assignment uuid PRIMARY KEY DEFAULT gen_random_uuid(),
			sponsor text NOT NULL, agent text NOT NULL REFERENCES auth_agent(id), org text NOT NULL,
			run uuid NOT NULL, attempt int NOT NULL CHECK(attempt>0), runtime uuid NOT NULL,
			public_key text NOT NULL UNIQUE, lease timestamptz NOT NULL, UNIQUE(run,attempt),
			source text NOT NULL, source_aud text NOT NULL, target text NOT NULL, target_aud text NOT NULL,
			operation text NOT NULL CHECK(operation='gateway:mcp:status'),
			state text NOT NULL DEFAULT 'pending', locator uuid UNIQUE, sid text, expires timestamptz
		);
		CREATE FUNCTION fixture_transition() RETURNS trigger LANGUAGE plpgsql AS $$
		BEGIN
			IF OLD.state='pending' AND NEW.state='issued' AND NEW.locator IS NOT NULL
				AND NEW.sid IS NOT NULL AND NEW.expires <= OLD.lease
				AND NEW.expires <= clock_timestamp()+interval '30 seconds'
				AND NEW.expires > clock_timestamp() THEN RETURN NEW; END IF;
			IF OLD.state IN ('pending','issued') AND (NEW.state='revoked' OR
				(OLD.state='issued' AND NEW.state='spent' AND OLD.expires>clock_timestamp()))
				AND (NEW.locator,NEW.sid,NEW.expires) IS NOT DISTINCT FROM (OLD.locator,OLD.sid,OLD.expires)
				THEN RETURN NEW; END IF;
			RAISE EXCEPTION 'illegal transition' USING ERRCODE='restrict_violation';
		END $$;
		CREATE TRIGGER fixture_transition BEFORE UPDATE ON fixture_run FOR EACH ROW EXECUTE FUNCTION fixture_transition();
		GRANT SELECT ON fixture_run, fixture_pair TO "${roleName}";
		GRANT UPDATE(state,locator,sid,expires) ON fixture_run TO "${roleName}";`);
	const harness = await apps.provisionApp(await who("owner-user"), {
		app: "harness",
		audience: "https://harness.test",
		redirects: [callback],
	});
	const source = await machine(harness);
	const target = await machine(gateway);
	const userToken = async (session: string) =>
		String(
			(await exchange(harness, await code(harness, session))).access_token,
		);
	const sponsor = await userToken(agentAlice);
	const ownerToken = await userToken(agentOwner);
	const delegate = "harness:gateway:delegate";
	const statusOp = "gateway:mcp:status";
	const wider = "gateway:llm:stream";
	await expect(
		await manifest(source, "harness", { permissions: [delegate] }, "*"),
		200,
	);
	await expect(
		await manifest(target, "gateway", { permissions: [statusOp, wider] }, "*"),
		200,
	);
	await expect(await decision(target, sponsor, "acme"), 401);
	assert.equal(
		(
			await authorize(harness, agentAlice, { resource: gateway.audience })
		).target.searchParams.get("error"),
		"invalid_target",
		"no resource bridge",
	);
	const bound = (list: string[]) =>
		setCeiling("owner-user", "acme", { permissions: list });
	const policy = (role: string, list: string[]) =>
		setRoleGrants("owner-user", "acme", role, list);
	await aliceRole("engineer");
	await bound([statusOp, delegate]);
	await policy("engineer", [statusOp, delegate, wider]);
	await policy("runner", [statusOp, wider]);
	const runner = await newAgent("acme", "one-shot");
	await apps.setAgentRoles(await who("owner-user"), "acme", runner, {
		roles: ["runner"],
	});
	const pair = () =>
		owner`INSERT INTO fixture_pair VALUES (${harness.client_id},${gateway.client_id})`;
	await pair();
	const assign = async (
		lease = new Date(Date.now() + 120_000),
		agent = runner,
	) => {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519");
		const key = publicKey.export({ format: "jwk" }).x as string;
		const [r] =
			await owner`INSERT INTO fixture_run(sponsor,agent,org,run,attempt,runtime,public_key,lease,source,source_aud,target,target_aud,operation)
		 VALUES ('alice',${agent},'acme',gen_random_uuid(),1,gen_random_uuid(),${key},${lease},${harness.client_id},${harness.audience},${gateway.client_id},${gateway.audience},${statusOp}) RETURNING *`;
		return { r, privateKey };
	};
	// A column grant alone would allow a terminal state to be undone.
	const { r: barrier } = await assign();
	await owner`UPDATE fixture_run SET state='revoked' WHERE assignment=${barrier.assignment}`;
	assert.equal(
		await sqlState(
			() =>
				runtime`UPDATE fixture_run SET state='pending' WHERE assignment=${barrier.assignment}`,
		),
		"23001",
		"runtime cannot reopen revoked assignment",
	);
	const runGrant = (db = runtimeSql, afterEligibility?: () => Promise<void>) =>
		fixtureRunGrants(db, apps, bootstrap.verifyAccessToken, {
			fixture: true,
			origin,
			afterEligibility,
		});
	const act = runGrant();
	assert.throws(
		() =>
			fixtureRunGrants(runtimeSql, apps, bootstrap.verifyAccessToken, {
				fixture: false as true,
				origin,
			}),
		/fixture_only/,
		"explicit opt-in",
	);
	type Input = Parameters<typeof act>[0];
	const issue = (id: string, user = sponsor, machine = source): Input => ({
		action: "issue",
		id,
		machine,
		user,
	});
	const revoke = (id: string, token: string): Input => ({
		action: "revoke",
		id,
		token,
	});
	const outcome = async (input: Input, check = act) =>
		check(input).then(
			() => "allow",
			(e: unknown) => (e instanceof Refused ? e.reason : "error"),
		);
	const denied = async (input: Input, reason: string, label: string) => {
		const count = () =>
			rows(
				owner`SELECT count(*)::int AS n FROM auth_audit WHERE kind='run.deny' AND detail->>'reason'=${reason}`,
			);
		const n = await count();
		assert.equal(await outcome(input), reason, label);
		assert.equal(await count(), n + 1, `denial durable: ${label}`);
	};
	const prepare = async (assignment = assign(), user = sponsor) => {
		const { r, privateKey } = await assignment;
		const { id, expires } = await act(issue(r.assignment, user));
		const proof = (
			override: Record<string, string | number> = {},
			key = privateKey,
		) => {
			const a: Record<string, unknown> = { ...r, locator: id, ...override };
			return sign(
				null,
				Buffer.from(
					JSON.stringify([
						"fixture/status/v1",
						a.locator,
						a.assignment,
						a.run,
						a.attempt,
						a.runtime,
						a.agent,
						a.org,
						a.sponsor,
						a.target,
						a.target_aud,
						a.operation,
					]),
				),
				key,
			).toString("base64url");
		};
		const use = {
			action: "consume" as const,
			id,
			machine: target,
			operation: statusOp,
			proof: proof(),
		};
		return { r, proof, use, expires };
	};
	await scenario("run-bindings", async () => {
		const { r } = await assign();
		const bob = await userToken(agentBob);
		const injected = {
			...issue(r.assignment),
			run: crypto.randomUUID(),
			public_key: "self-asserted",
		};
		await denied(injected, "command", "client cannot supply run or key");
		await denied(
			issue(
				r.assignment,
				await mint(sponsor, { aud: [harness.audience, gateway.audience] }),
			),
			"binding",
			"no second audience",
		);
		await denied(
			issue(
				r.assignment,
				await mint(sponsor, { aud: `${origin}/api/auth/oauth2/userinfo` }),
			),
			"binding",
			"userinfo alone",
		);
		await denied(
			issue(crypto.randomUUID()),
			"unknown",
			"no invented assignment",
		);
		await denied(
			issue(r.assignment, bob),
			"sponsor",
			"no sponsor substitution",
		);
		await denied(issue(r.assignment, source), "user", "machine is not sponsor");
		await denied(
			issue(r.assignment, sponsor, sponsor),
			"machine",
			"user is not harness",
		);
		await denied(issue(r.assignment, "opaque"), "token", "signature required");
		await denied(
			issue(
				r.assignment,
				await mint(sponsor, { sid: (await claims(bob)).sid }),
			),
			"session",
			"session ownership",
		);
		await denied(
			issue(r.assignment, await mint(sponsor, { sid: undefined })),
			"user",
			"session claim",
		);
		await denied(
			issue(r.assignment, await mint(sponsor, { scope: "apps:register" })),
			"user",
			"user scope",
		);
		const { use } = await prepare();
		for (const [side, token] of [
			["harness", source],
			["user", sponsor],
			["target", target],
		] as const) {
			const request = (t: string) =>
				side === "target"
					? { ...use, machine: t }
					: side === "user"
						? issue(r.assignment, t)
						: issue(r.assignment, sponsor, t);
			for (const key of ["azp", "client_id", "aud"]) {
				await denied(
					request(await mint(token, { [key]: "other" })),
					"binding",
					`${side} ${key}`,
				);
			}
			if (side !== "user")
				for (const [k, v] of Object.entries({
					scope: "openid",
					sid: "x",
					sub: "alice",
				}))
					await denied(
						request(await mint(token, { [k]: v })),
						"machine",
						`${side} ${k}`,
					);
		}
		await denied({ ...use, machine: source }, "binding", "no source as target");
		await denied(revoke(use.id, bob), "revoker", "not owner");
		await denied(revoke(use.id, target), "binding", "not harness");
		await act(
			issue(r.assignment, await mint(sponsor, {}), await mint(source, {})),
		);
		await act({ ...use, machine: await mint(target, {}) });
	});
	await scenario("run-possession-cap-and-restart", async () => {
		const { r, use, proof, expires } = await prepare();
		assert.ok(+expires <= Date.now() + 30_000, "short maximum");
		await denied({ ...use, proof: "" }, "proof", "locator alone");
		await denied(
			{ ...use, proof: proof({}, (await assign()).privateKey) },
			"proof",
			"wrong key",
		);
		for (const field of [
			"locator",
			"assignment",
			"run",
			"attempt",
			"runtime",
			"agent",
			"org",
			"sponsor",
			"target",
			"target_aud",
			"operation",
		]) {
			await denied(
				{
					...use,
					proof: proof({ [field]: field === "attempt" ? 2 : "other" }),
				},
				"proof",
				`proof ${field}`,
			);
		}
		await bound([statusOp, wider, delegate]);
		await denied(
			{ ...use, operation: wider },
			"operation",
			"rights expansion cannot widen cap",
		);
		await act(use);
		const child = Bun.spawn(
			[
				process.execPath,
				"--no-env-file",
				`${import.meta.dir}/run-grant-fixture.ts`,
			],
			{
				env: {
					STELLARC_AUTH_ORIGIN: origin,
					STELLARC_AUTH_SECRET: secret,
					STELLARC_AUTH_DATABASE_URL: runtimeDsn,
				},
				stdin: new Blob([JSON.stringify(use)]),
				stdout: "pipe",
				stderr: "ignore",
				timeout: 5000,
			},
		);
		assert.equal(await child.exited, 0, "replay worker");
		assert.equal(
			(await new Response(child.stdout).text()).trim(),
			"terminal",
			"replay after restart",
		);
		await denied(issue(r.assignment), "terminal", "lost reply cannot reissue");
		await denied(revoke(use.id, source), "terminal", "spent stays spent");
		assert.equal(
			await sqlState(
				() =>
					runtime`UPDATE fixture_run SET state='issued' WHERE locator=${use.id}`,
			),
			"23001",
			"spent final SQL",
		);
		const audit =
			await owner`SELECT actor,subject,kind,detail FROM auth_audit WHERE detail->>'assignment'=${r.assignment} ORDER BY id`;
		const changes = audit.filter((x) => x.kind !== "run.deny");
		assert.deepEqual(
			changes.map((x) => [
				x.actor,
				x.subject,
				x.kind,
				x.detail.run,
				x.detail.locator,
			]),
			[
				[
					`client:${harness.client_id}`,
					"user:alice",
					"run.issue",
					r.run,
					use.id,
				],
				[`agent:${runner}`, "user:alice", "run.consume", r.run, use.id],
			],
			"one attributed issue and use",
		);
		assert.ok(
			![source, target, sponsor, use.proof].some((x) =>
				JSON.stringify(audit).includes(x),
			),
			"no secrets in audit",
		);
	});
	await scenario("run-live-authority", async () => {
		const { use } = await prepare();
		const { r } = await assign();
		const both = async (reason: string, label: string) => {
			await denied(issue(r.assignment), reason, `issue ${label}`);
			await denied(use, reason, `consume ${label}`);
		};
		await aliceRole("viewer");
		await both("delegate", "membership role lost");
		await aliceRole("engineer");
		await owner`DELETE FROM fixture_pair`;
		await both("pair", "no pair");
		await pair();
		await policy("engineer", [statusOp]);
		await both("delegate", "no delegation");
		await policy("engineer", [delegate]);
		await both("human", "no sponsor grant");
		await policy("engineer", [delegate, statusOp]);
		await policy("runner", []);
		await both("agent", "no agent grant");
		await policy("runner", [statusOp]);
		await apps.setAgentRoles(await who("owner-user"), "acme", runner, {
			roles: [],
		});
		await both("agent", "no roles");
		await apps.setAgentRoles(await who("owner-user"), "acme", runner, {
			roles: ["runner"],
		});
		await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
		await both("session", "ban");
		await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
		await bound([delegate]);
		await both("human", "ceiling");
		await bound([delegate, statusOp]);
		// Taken away for good: its grants go first, or the tables refuse it.
		await owner`DELETE FROM auth_role_grant WHERE permission=${statusOp}`;
		await owner`DELETE FROM auth_org_ceiling WHERE permission=${statusOp}`;
		await owner`DELETE FROM auth_permission WHERE permission=${statusOp}`;
		await both("human", "taken from the catalog, and its grants with it");
		await owner`INSERT INTO auth_permission VALUES ('gateway',${statusOp})`;
		await both("human", "listed again");
		await bound([delegate, statusOp]);
		await policy("engineer", [delegate, statusOp]);
		await policy("runner", [statusOp]);
		await owner`UPDATE "oauthClient" SET disabled=true WHERE "clientId"=${gateway.client_id}`;
		try {
			await both("registration", "disabled client");
			await act(revoke(use.id, ownerToken));
		} finally {
			await owner`UPDATE "oauthClient" SET disabled=false WHERE "clientId"=${gateway.client_id}`;
		}
		await denied(use, "terminal", "owner can revoke while target offline");
		const gone = await userToken(await cookie("alice"));
		const ended = await prepare(assign(), gone);
		await owner`DELETE FROM session WHERE id=${String((await claims(gone)).sid)}`;
		await denied(ended.use, "session", "session ended");
		const other = await newAgent("beta", "wrong-org");
		await setRoleGrants("owner-user", "beta", "runner", []);
		await apps.setAgentRoles(await who("owner-user"), "beta", other, {
			roles: ["runner"],
		});
		await denied(
			issue((await assign(undefined, other)).r.assignment),
			"unknown_agent",
			"org bound",
		);
	});
	await scenario("run-deadlines", async () => {
		const short = Math.floor(Date.now() / 1000) + 6;
		const jwt = await prepare(assign(), await mint(sponsor, { exp: short }));
		assert.equal(+jwt.expires, short * 1000, "token bound");
		const sessionUser = await userToken(await cookie("alice"));
		await owner`UPDATE session SET "expiresAt"=${new Date(short * 1000)} WHERE id=${String((await claims(sessionUser)).sid)}`;
		assert.equal(
			+(await prepare(assign(), sessionUser)).expires,
			short * 1000,
			"session bound",
		);
		const lease = new Date(Date.now() + 1400);
		const { use, expires } = await prepare(assign(lease));
		assert.equal(+expires, +lease, "lease bound");
		let wait: Promise<string> | undefined;
		await owner.begin(async (tx) => {
			await tx`SELECT 1 FROM fixture_run WHERE locator=${use.id} FOR UPDATE`;
			wait = outcome(use);
			assert.equal(await lockWaiters(1), 1, "waiting past lease");
			await Bun.sleep(Math.max(0, +lease - Date.now() + 50));
		});
		assert.equal(await wait, "expired", "expired behind lock");
		await denied(
			issue((await assign(new Date(0))).r.assignment),
			"expired",
			"expired lease",
		);
	});
	await scenario("run-revokers-and-races", async () => {
		for (const [token, actor] of [
			[sponsor, "user:alice"],
			[source, `client:${harness.client_id}`],
			[ownerToken, "user:owner-user"],
		]) {
			const { use } = await prepare();
			await act(revoke(use.id, token));
			await denied(use, "terminal", "revoked");
			assert.equal(
				(
					await owner`SELECT actor FROM auth_audit WHERE kind='run.revoke' AND detail->>'locator'=${use.id}`
				)[0]?.actor,
				actor,
				"revoker attribution",
			);
		}
		const race = async (
			assignment: string,
			a: Input,
			b: Input,
			label: string,
		) => {
			const pending: Promise<string>[] = [];
			await owner.begin(async (tx) => {
				await tx`SELECT 1 FROM fixture_run WHERE assignment=${assignment} FOR UPDATE`;
				for (const input of [a, b]) {
					pending.push(outcome(input));
					assert.equal(
						await lockWaiters(pending.length),
						pending.length,
						"witness queued contenders",
					);
				}
			});
			assert.deepEqual(
				await Promise.all(pending),
				["allow", "conflict"],
				label,
			);
		};
		const pendingRun = await assign();
		await race(
			pendingRun.r.assignment,
			revoke(pendingRun.r.assignment, source),
			issue(pendingRun.r.assignment),
			"cancel before issue",
		);
		await denied(issue(pendingRun.r.assignment), "terminal", "cancel durable");
		const { r } = await assign();
		await race(
			r.assignment,
			issue(r.assignment),
			issue(r.assignment),
			"one issue",
		);
		await denied(issue(r.assignment), "terminal", "retry one grant");
		for (const order of ["use-use", "use-revoke", "revoke-use"]) {
			const { use, r } = await prepare();
			const cancel = revoke(use.id, source);
			await race(
				r.assignment,
				order.startsWith("use") ? use : cancel,
				order.endsWith("use") ? use : cancel,
				order,
			);
			await denied(use, "terminal", "no second use");
		}
	});
	await scenario("run-rollback-and-acls", async () => {
		for (const sql of [
			"DELETE FROM fixture_run",
			"TRUNCATE fixture_run",
			"UPDATE fixture_run SET public_key='x'",
			"INSERT INTO fixture_run DEFAULT VALUES",
			"DELETE FROM fixture_pair",
		]) {
			assert.equal(await sqlState(() => runtime.unsafe(sql)), "42501", sql);
		}
		const { r } = await assign();
		const { use } = await prepare();
		assert.equal(
			await sqlState(
				() =>
					runtime`UPDATE fixture_run SET expires=now()+interval '1 hour' WHERE locator=${use.id}`,
			),
			"23001",
			"no extension",
		);
		for (const input of [issue(r.assignment), use, revoke(use.id, source)]) {
			await owner`ALTER TABLE auth_audit ADD CONSTRAINT fixture_fault CHECK(kind<>${owner.unsafe(`'run.${input.action}'`)}) NOT VALID`;
			try {
				await denied(input, "unavailable", `audit failure ${input.action}`);
			} finally {
				await owner`ALTER TABLE auth_audit DROP CONSTRAINT fixture_fault`;
			}
		}
		await act(issue(r.assignment));
		await act(use);
	});
	await scenario("run-goes-on-beside-other-audit-rows", async () => {
		const { use } = await prepare();
		const { r } = await assign();
		for (const input of [issue(r.assignment), use]) {
			let times = 0;
			const beside = runGrant(runtimeSql, async () => {
				if (!times++)
					await apps.record("run.deny", "anonymous", "anonymous", {});
			});
			assert.equal(await outcome(input, beside), "allow");
			assert.equal(times, 2, "decided again");
		}
	});
	await scenario("run-snapshot", async () => {
		const { use } = await prepare(); // Neither snapshot grants this operation.
		const { r } = await assign();
		for (const input of [issue(r.assignment), use]) {
			await bound([delegate]);
			let fired = false;
			const check = runGrant(runtimeSql, async () => {
				fired = true;
				await owner`UPDATE "user" SET banned=true WHERE id='alice'`;
				await bound([delegate, statusOp]);
			});
			try {
				assert.equal(
					await outcome(input, check),
					"human",
					`never authorized ${input.action}`,
				);
				assert.ok(fired, "eligibility seam");
			} finally {
				await owner`UPDATE "user" SET banned=false WHERE id='alice'`;
			}
		}
		await policy("runner", []);
		const raced = runGrant(runtimeSql, async () => {
			await apps.disableAgent(await who("owner-user"), "acme", runner);
			await policy("runner", [statusOp]);
		});
		assert.equal(
			await outcome(use, raced),
			"agent",
			"disable before widening agent rights",
		);
		await denied(use, "agent_disabled", "disable after issue");
		await denied(issue(r.assignment), "agent_disabled", "disable before issue");
	});
	assert.deepEqual(failures, [], "run grant cases");
});
