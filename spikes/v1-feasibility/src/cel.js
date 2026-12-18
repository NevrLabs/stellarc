// CEL in a Worker: @marcbachmann/cel-js (pure JS tree-walker, no eval/new Function)
// plus @bufbuild/cel as the comparison/fallback evaluator.
import { Environment } from "@marcbachmann/cel-js";
import { run as bufRun } from "@bufbuild/cel";

export const RULE = 'claims.org == "o1" && "admin" in claims.roles && !claims.guest';
const MAX_LIST = 64; // claims arrays longer than this are rejected at the trust boundary
const BUDGET = 10_000; // static cost units per rule

const env = new Environment({
  unlistedVariablesAreDyn: true,
  limits: { maxAstNodes: 500, maxDepth: 32, maxListElements: MAX_LIST, maxMapEntries: MAX_LIST, maxCallArguments: 8 },
});

// Static worst-case cost over the parsed AST: 1 per node; a comprehension (all/exists/map/
// filter macro) costs its body times the largest list it may iterate. cel-js has only
// parse-time structural limits, no runtime cost tracker (cel-go style), so this is ours.
export function cost(n) {
  if (!n || typeof n !== "object") return 0;
  const alt = n.meta?.alternate; // macros (all/exists/map/filter) hang their comprehension here
  if (alt && alt !== n) return cost(alt);
  if (Array.isArray(n)) return n.reduce((s, c) => s + cost(c), 0);
  if (n.op === "comprehension") return 1 + cost(n.args.iterable) + MAX_LIST * (1 + cost(n.args.step));
  if (typeof n.op === "string") return 1 + cost(n.args);
  return Object.values(n).reduce((s, c) => s + cost(c), 0);
}

export function guardedEval(expr, ctx) {
  for (const v of Object.values(ctx.claims ?? {})) if (Array.isArray(v) && v.length > MAX_LIST) throw new Error("claims list too long");
  const prog = env.parse(expr); // throws on maxAstNodes / maxDepth
  const c = cost(prog.ast);
  if (c > BUDGET) throw new Error(`rejected: static cost ${c} > budget ${BUDGET}`);
  return { cost: c, value: prog(ctx) };
}

const tryJson = (fn) => {
  try {
    const v = fn();
    return { ok: true, value: JSON.parse(JSON.stringify(v, (_, x) => (typeof x === "bigint" ? `${x}n` : x))) };
  } catch (e) {
    return { ok: false, error: `${e?.name}: ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}` };
  }
};

const roles = (n) => Array.from({ length: n }, (_, i) => `r${i}`);
const allow = { claims: { org: "o1", roles: ["dev", "admin"], guest: false } };
const DENY = {
  wrong_org: { claims: { org: "o2", roles: ["admin"], guest: false } },
  no_admin: { claims: { org: "o1", roles: ["dev"], guest: false } },
  guest: { claims: { org: "o1", roles: ["admin"], guest: true } },
};
const NESTED4 = 'claims.roles.all(a, claims.roles.all(b, claims.roles.all(c, claims.roles.all(d, a + b + c + d != ""))))';
const CEL_JS = {
  allow: () => guardedEval(RULE, allow),
  ...Object.fromEntries(Object.entries(DENY).map(([k, v]) => [k, () => guardedEval(RULE, v)])),
  one_level_exists: () => guardedEval('claims.roles.exists(r, r == "admin")', { claims: { roles: roles(63).concat("admin") } }),
  pathological_nested_comprehension: () => guardedEval(NESTED4, { claims: { roles: roles(64) } }),
  pathological_deep_nesting: () => guardedEval(`${"(".repeat(200)}true${")".repeat(200)}`, {}),
  pathological_huge_ast: () => guardedEval(Array.from({ length: 400 }, () => "true").join(" && "), {}),
  oversized_claims_list: () => guardedEval(RULE, { claims: { org: "o1", roles: roles(1000), guest: false } }),
};
const BUF = {
  allow: () => bufRun(RULE, allow),
  ...Object.fromEntries(Object.entries(DENY).map(([k, v]) => [k, () => bufRun(RULE, v)])),
};
const pick = (cases, only) => Object.fromEntries(Object.entries(cases).filter(([k]) => !only || k === only).map(([k, f]) => [k, tryJson(f)]));

// only=<case> runs one cel-js case (for per-case CPU); unguarded=N runs NESTED4 with no guard
// over N roles (N^4 iterations) to show what the cost bound prevents.
export function celReport({ only, unguardedN = 0 } = {}) {
  if (unguardedN > 0) return { unguarded: { n: unguardedN, iterations: unguardedN ** 4, result: tryJson(() => env.evaluate(NESTED4, { claims: { roles: roles(unguardedN) } })) } };
  if (only) return { cel_js: pick(CEL_JS, only) };
  return {
    rule: RULE,
    runtime_blocks_codegen: tryJson(() => new Function("return 1")()),
    runtime_blocks_eval: tryJson(() => (0, eval)("1+1")),
    cel_js: pick(CEL_JS),
    bufbuild_cel: pick(BUF),
  };
}
