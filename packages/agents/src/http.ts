import { timingSafeEqual } from "node:crypto";
import { Effect, Layer, ManagedRuntime, Predicate, Schema } from "effect";
import type { Sql } from "postgres";
import {
	type AgentsError,
	BadRequest,
	Forbidden,
	isAgentsError,
	NotFound,
	statusOf,
	Unauthenticated,
} from "./errors";
import {
	Attempt,
	Claim,
	CreateAgent,
	CreateBudget,
	CreateNode,
	CreateTask,
	Finish,
	Hello,
	ITEM_KINDS,
	Item,
	Items,
	PermissionDecision,
	PermissionPark,
	Start,
	UpdateBudget,
} from "./protocol";
import { AgentStore, type NodeRow } from "./store";

/** Resolves the operator principal for an org, or fails. Identity (STL-15) will
 * replace the default static-token resolver; the seam is this function. */
export type OperatorAuth = (
	org: string,
	authorization: string | undefined,
) => Effect.Effect<string, AgentsError>;

const bearer = (h: string | undefined) =>
	h?.match(/^Bearer\s+(.+)$/i)?.[1]?.trim();

/** v0 operator auth: one static token from STELLARC_OPERATOR_TOKEN, all orgs. */
export const staticOperatorAuth =
	(token: string | undefined): OperatorAuth =>
	(_org, authorization) => {
		const given = bearer(authorization);
		if (!given)
			return Effect.fail(
				new Unauthenticated({ message: "Authentication required" }),
			);
		if (
			!token ||
			Buffer.byteLength(given) !== Buffer.byteLength(token) ||
			!timingSafeEqual(Buffer.from(given), Buffer.from(token))
		)
			return Effect.fail(new Forbidden({ message: "Access denied" }));
		return Effect.succeed("operator");
	};

const json = (status: number, body: unknown) =>
	new Response(JSON.stringify(body), {
		status,
		headers: {
			"content-type": "application/json",
			"cache-control": "no-store",
		},
	});

export const ORG = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/;

// ── items ingest: unknown-kind tolerance (NEVR-890) ─────────────────────────

/** One element dropped at the items seam: a node running ahead of the
 * plane's protocol emitted an item kind the plane has not learned yet
 * (NEVR-890, Paseo #11284 fix class — an unknown variant costs one element,
 * never the batch). The record is DATA, never silence: an operator sees the
 * node is ahead before the plane learns the kind. */
export interface SkippedItem {
	readonly seq: number;
	readonly kind: string;
	/** Path of the dropped literal, in the strict decoder's message format
	 * (e.g. `["items"][1]["kind"]`). */
	readonly path: string;
}

/** The items route's decoded report: the elements that persist plus the
 * unknown-kind elements dropped at the seam. */
export interface ItemsReport {
	readonly attempt: number;
	readonly items: ReadonlyArray<Item>;
	readonly skipped: ReadonlyArray<SkippedItem>;
}

export interface AgentsHttp {
	readonly matches: (request: Request) => boolean;
	readonly handler: (request: Request) => Promise<Response>;
	readonly store: AgentStore;
	readonly dispose: () => Promise<void>;
}

export function agentsHttp(
	sql: Sql,
	options: {
		operatorAuth: OperatorAuth;
		telemetry?: Layer.Layer<never>;
		/** Share with every other build of `telemetry` (one MeterProvider). */
		memoMap?: Layer.MemoMap;
		leaseMs?: number;
	},
): AgentsHttp {
	const store = new AgentStore(sql, options.leaseMs);
	const runtime = ManagedRuntime.make(options.telemetry ?? Layer.empty, {
		memoMap: options.memoMap,
	});
	const body = <S extends Schema.Constraint>(
		schema: S,
		request: Request,
	): Effect.Effect<S["Type"], AgentsError, S["DecodingServices"]> =>
		Effect.flatMap(
			Effect.tryPromise({
				try: () => request.json(),
				catch: () => new BadRequest({ message: "Invalid JSON body" }),
			}),
			(raw) =>
				Schema.decodeUnknownEffect(schema)(raw ?? {}).pipe(
					Effect.mapError(
						(e) => new BadRequest({ message: e.message.slice(0, 500) }),
					),
				),
		);
	const nodeAuth = (request: Request) =>
		store.authenticateNode(
			bearer(request.headers.get("authorization") ?? undefined),
		);

	// ── items ingest: unknown-kind tolerance (NEVR-890) — the exported
	// record types live at module scope; the decode below is route-local.

	/** Report envelope for the tolerant pass: the `Items` shape with per-element
	 * strictness removed — elements classify individually below. Everything
	 * else (attempt, array-ness, the 500 cap) stays exactly as strict as
	 * `Items` itself. */
	const ItemsEnvelope = Schema.Struct({
		attempt: Schema.Int.pipe(Schema.check(Schema.isGreaterThan(0))),
		items: Schema.Array(Schema.Unknown).pipe(
			Schema.check(Schema.isMaxLength(500)),
		),
	});

	/** One element's decode, failure mapped to null: the classifier below
	 * decides what a failure means. */
	const tryItem = (element: unknown) =>
		Schema.decodeUnknownEffect(Item)(element).pipe(
			Effect.map((item): Item | null => item),
			Effect.catch(() => Effect.succeed(null)),
		);

	/** The items route's tolerant decode. A clean report decodes strictly —
	 * byte-identical to every other route. On strict failure each element
	 * decodes individually: an element whose ONLY failure is an unknown `kind`
	 * literal — proven by substituting a known literal and re-validating — is
	 * dropped and recorded. Anything else (a known kind with a malformed field,
	 * a bad envelope, an unknown kind that is ALSO malformed) still rejects the
	 * whole report with the strict decode's message: the transcript must not
	 * lose known-shaped items invisibly (Paseo's known-bad rule). */
	const itemsBody = (
		request: Request,
	): Effect.Effect<ItemsReport, AgentsError> =>
		Effect.flatMap(
			Effect.tryPromise({
				try: () => request.json(),
				catch: () => new BadRequest({ message: "Invalid JSON body" }),
			}),
			(raw) => {
				const input = raw ?? {};
				return Schema.decodeUnknownEffect(Items)(input).pipe(
					Effect.map(
						(right): ItemsReport => ({
							attempt: right.attempt,
							items: right.items,
							skipped: [],
						}),
					),
					Effect.catch((strictError) =>
						// Tolerant pass. The envelope first: a report-level failure
						// (bad attempt, non-array items, the 500 cap) rejects with
						// the strict message, exactly as before.
						Schema.decodeUnknownEffect(ItemsEnvelope)(input).pipe(
							Effect.mapError(
								() =>
									new BadRequest({
										message: strictError.message.slice(0, 500),
									}),
							),
							Effect.flatMap((envelope) =>
								Effect.gen(function* () {
									const items: Array<Item> = [];
									const skipped: Array<SkippedItem> = [];
									for (const [index, element] of envelope.items.entries()) {
										const decoded = yield* tryItem(element);
										if (decoded !== null) {
											items.push(decoded);
											continue;
										}
										if (Predicate.isObject(element)) {
											const kind = (element as { kind?: unknown }).kind;
											if (
												typeof kind === "string" &&
												!(ITEM_KINDS as ReadonlyArray<string>).includes(kind)
											) {
												// Prove the kind literal was the element's ONLY
												// failure: substitute a known literal and decode
												// again — kind never affects the other fields.
												const substituted = yield* tryItem({
													...element,
													kind: "message",
												});
												if (substituted !== null) {
													skipped.push({
														seq: substituted.seq,
														kind,
														path: `["items"][${index}]["kind"]`,
													});
													continue;
												}
											}
										}
										// A known kind with a bad field — or an unknown kind
										// that is ALSO malformed — fails the report: the
										// transcript must not silently shrink.
										return yield* Effect.fail(
											new BadRequest({
												message: strictError.message.slice(0, 500),
											}),
										);
									}
									return { attempt: envelope.attempt, items, skipped };
								}),
							),
						),
					),
				);
			},
		);

	const route = (
		request: Request,
	): Effect.Effect<Response, AgentsError | Error> => {
		const url = new URL(request.url);
		const parts = url.pathname.split("/").filter(Boolean);
		const m = request.method;
		// ── node surface: /v1/node/... ──────────────────────────────────────
		if (parts[0] === "v1" && parts[1] === "node") {
			return Effect.gen(function* () {
				const n: NodeRow = yield* nodeAuth(request);
				const rest = parts.slice(2);
				if (m === "POST" && rest.join("/") === "hello") {
					const h = yield* body(Hello, request);
					return json(200, yield* store.hello(n, h.version, h.harnesses));
				}
				if (m === "POST" && rest.join("/") === "claim") {
					const c = yield* body(Claim, request);
					const task = yield* store.claim(n, c.waitMs);
					return task
						? json(200, { task })
						: new Response(null, { status: 204 });
				}
				if (m === "POST" && rest[0] === "tasks" && rest.length === 3) {
					const [, id, action] = rest;
					if (action === "start") {
						const s = yield* body(Start, request);
						return json(
							200,
							yield* store.start(
								n,
								id,
								s.attempt,
								s.nativeSessionId,
								s.contextReceipt,
							),
						);
					}
					if (action === "heartbeat") {
						const a = yield* body(Attempt, request);
						return json(200, yield* store.heartbeat(n, id, a.attempt));
					}
					if (action === "items") {
						const report = yield* itemsBody(request);
						const { inserted } = yield* store.appendItems(
							n,
							id,
							report.attempt,
							report.items,
						);
						if (report.skipped.length > 0) {
							// Paseo logs "Skipped message elements…" — the same
							// signal here: the response carries the data, the log
							// line carries the operator alarm.
							yield* Effect.logInfo(
								`stellarc.agents.items: skipped ${report.skipped.length} unknown-kind element(s): ${report.skipped
									.map((s) => `seq=${s.seq} kind=${s.kind} at ${s.path}`)
									.join(", ")
									.slice(0, 500)}`,
							);
						}
						return json(200, { inserted, skipped: report.skipped });
					}
					if (action === "finish") {
						const f = yield* body(Finish, request);
						return json(200, yield* store.finish(n, id, f));
					}
					if (action === "permission") {
						const pr = yield* body(PermissionPark, request);
						return json(200, yield* store.permissionRequest(n, id, pr));
					}
				}
				return yield* Effect.fail(new NotFound({ message: "No such route" }));
			});
		}
		// ── operator surface: /orgs/:org/v1/{nodes,agents,tasks} ────────────
		const [, org, , kind, id, action] = parts;
		return Effect.gen(function* () {
			if (!ORG.test(org ?? ""))
				return yield* Effect.fail(new BadRequest({ message: "Invalid org" }));
			const actor = yield* options.operatorAuth(
				org,
				request.headers.get("authorization") ?? undefined,
			);
			yield* Effect.annotateCurrentSpan({ "stellarc.org": org });
			if (kind === "nodes" && !id) {
				if (m === "POST") {
					const b = yield* body(CreateNode, request);
					return json(201, yield* store.createNode(org, actor, b.name));
				}
				if (m === "GET")
					return json(200, { nodes: yield* store.listNodes(org) });
			}
			if (kind === "agents" && !id) {
				if (m === "POST") {
					const b = yield* body(CreateAgent, request);
					return json(201, yield* store.createAgent(org, actor, b));
				}
				if (m === "GET")
					return json(200, { agents: yield* store.listAgents(org) });
			}
			if (kind === "budgets") {
				if (!id && m === "POST") {
					const b = yield* body(CreateBudget, request);
					return json(201, yield* store.createBudget(org, actor, b));
				}
				if (!id && m === "GET")
					return json(200, { budgets: yield* store.listBudgets(org) });
				if (id && !action && m === "GET")
					return json(200, yield* store.getBudget(org, id));
				if (id && !action && m === "PATCH") {
					const b = yield* body(UpdateBudget, request);
					return json(200, yield* store.updateBudget(org, actor, id, b));
				}
				if (id && action === "delete" && m === "POST")
					return json(200, yield* store.deleteBudget(org, actor, id));
			}
			if (kind === "tasks") {
				if (!id && m === "POST") {
					const b = yield* body(CreateTask, request);
					return json(201, yield* store.createTask(org, actor, b));
				}
				if (!id && m === "GET")
					return json(200, {
						tasks: yield* store.listTasks(
							org,
							url.searchParams.get("agentId") ?? undefined,
						),
					});
				if (id && !action && m === "GET")
					return json(200, yield* store.getTask(org, id));
				if (id && action === "cancel" && m === "POST")
					return json(200, yield* store.cancelTask(org, actor, id));
				if (id && action === "permission" && m === "POST") {
					const b = yield* body(PermissionDecision, request);
					return json(200, yield* store.resolvePermission(org, actor, id, b));
				}
			}
			return yield* Effect.fail(new NotFound({ message: "No such route" }));
		});
	};

	return {
		store,
		matches: (request) => {
			const p = new URL(request.url).pathname;
			return (
				p.startsWith("/v1/node/") ||
				/^\/orgs\/[^/]+\/v1\/(nodes|agents|tasks|budgets)(\/|$)/.test(p)
			);
		},
		handler: (request) =>
			runtime.runPromise(
				route(request).pipe(
					Effect.catch((error: AgentsError | Error) =>
						Effect.succeed(
							isAgentsError(error)
								? json(statusOf(error), {
										_tag: error._tag,
										message: error.message,
									})
								: json(500, {
										_tag: "InternalError",
										message: "Internal server error",
									}),
						),
					),
					Effect.withSpan("stellarc.agents.request", {
						attributes: {
							"http.request.method": request.method,
						},
					}),
				),
			),
		dispose: () => runtime.dispose(),
	};
}
