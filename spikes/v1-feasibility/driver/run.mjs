// Same driver against any running instance (wrangler dev or workerd):
//   node driver/run.mjs <base-url> <label>
// Prints one JSON report; exit 1 if any required check fails.
import { isDeepStrictEqual } from "node:util";

const base = process.argv[2] ?? "http://127.0.0.1:8787";
const label = process.argv[3] ?? "run";
const checks = [];
const check = (name, ok, detail) => { checks.push({ name, ok: !!ok }); if (!ok) console.error("FAIL", name, JSON.stringify(detail)?.slice(0, 600)); };

async function req(path, { method = "GET", body, cookie, form } = {}) {
  const headers = { origin: base };
  if (cookie) headers.cookie = cookie;
  if (body) headers["content-type"] = "application/json";
  if (form) headers["content-type"] = "application/x-www-form-urlencoded";
  const t0 = performance.now();
  const res = await fetch(base + path, { method, headers, body: form ? new URLSearchParams(form) : body && JSON.stringify(body) });
  const text = await res.text();
  let data; try { data = JSON.parse(text); } catch { data = text.slice(0, 300); }
  return { status: res.status, ms: Math.round(performance.now() - t0), data, setCookie: res.headers.getSetCookie() };
}

for (let i = 0; ; i++) {
  try { if ((await fetch(base + "/health")).ok) break; } catch {}
  if (i > 600) throw new Error("not ready");
  await new Promise((r) => setTimeout(r, 100));
}

const report = { base, label };

// 3. CEL
const cel = await req("/cel");
report.cel = cel.data;
const c = cel.data.cel_js;
check("cel.codegen_blocked_in_runtime", !cel.data.runtime_blocks_codegen.ok && !cel.data.runtime_blocks_eval.ok, cel.data);
check("cel.allow", c.allow.ok && c.allow.value.value === true, c.allow);
check("cel.deny_cases", ["wrong_org", "no_admin", "guest"].every((k) => c[k].ok && c[k].value.value === false), c);
check("cel.one_level_exists_allowed", c.one_level_exists.ok && c.one_level_exists.value.value === true, c.one_level_exists);
const b = cel.data.bufbuild_cel;
check("cel.bufbuild_same_answers", b.allow.value === true && ["wrong_org", "no_admin", "guest"].every((k) => b[k].ok && b[k].value === false), b);
check("cel.reject_nested_comprehension", !c.pathological_nested_comprehension.ok && /static cost/.test(c.pathological_nested_comprehension.error), c.pathological_nested_comprehension);
check("cel.reject_deep_nesting", !c.pathological_deep_nesting.ok, c.pathological_deep_nesting);
check("cel.reject_huge_ast", !c.pathological_huge_ast.ok, c.pathological_huge_ast);
check("cel.reject_oversized_claims", !c.oversized_claims_list.ok, c.oversized_claims_list);
const ung = await req("/cel?unguarded=40");
report.cel_unguarded = { wall_ms: ung.ms, ...ung.data.unguarded };

// 2. Drizzle dual dialect
report.pg_setup = (await req("/pg/setup")).data;
const [dc, pc] = [await req("/do/crud"), await req("/pg/crud")];
report.crud = { do: dc.data, pg: pc.data };
const diff = {};
for (const k of Object.keys(dc.data.portable)) diff[k] = isDeepStrictEqual(dc.data.portable[k], pc.data.portable[k]) ? "identical" : { do: dc.data.portable[k], pg: pc.data.portable[k] };
report.crud_diff = diff;
// Known non-port (finding, not a pass): async db.transaction() does not roll back on DO SQLite.
const KNOWN = ["tx_rollback"];
check("drizzle.portable_steps_identical_except_known", Object.entries(diff).every(([k, v]) => v === "identical" || KNOWN.includes(k)), diff);
report.known_non_portable = Object.fromEntries(KNOWN.map((k) => [k, diff[k]]));
check("drizzle.cas_ok_one_row", dc.data.portable.cas_ok?.length === 1, dc.data.portable.cas_ok);
check("drizzle.cas_stale_zero_rows", Array.isArray(dc.data.portable.cas_stale) && dc.data.portable.cas_stale.length === 0, dc.data.portable.cas_stale);

// 1. Better Auth on both stores
for (const store of ["do", "pg"]) {
  const a = `/${store}/api/auth`;
  const email = `${label}-${store}-${Date.now()}@spike.test`;
  const r = {};
  r.sign_up = await req(`${a}/sign-up/email`, { method: "POST", body: { email, password: "correct horse battery", name: "Spike" } });
  r.dup_sign_up = await req(`${a}/sign-up/email`, { method: "POST", body: { email, password: "correct horse battery", name: "Spike" } });
  r.bad_password = await req(`${a}/sign-in/email`, { method: "POST", body: { email, password: "wrong password!!" } });
  r.sign_in = await req(`${a}/sign-in/email`, { method: "POST", body: { email, password: "correct horse battery" } });
  const cookie = r.sign_in.setCookie.map((s) => s.split(";")[0]).join("; ");
  r.session = await req(`${a}/get-session`, { cookie });
  r.discovery = await req(`${a}/.well-known/openid-configuration`);
  r.token_exchange = await req(`${a}/oauth2/token`, { method: "POST", form: {
    grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: "x",
    subject_token_type: "urn:ietf:params:oauth:token-type:access_token", client_id: "spike-client" } });
  for (const v of Object.values(r)) delete v.setCookie;
  report[`auth_${store}`] = r;
  check(`auth.${store}.sign_up`, r.sign_up.status === 200 && r.sign_up.data?.user?.email === email, r.sign_up);
  check(`auth.${store}.dup_rejected`, r.dup_sign_up.status >= 400, r.dup_sign_up);
  check(`auth.${store}.bad_password_401`, r.bad_password.status === 401, r.bad_password);
  check(`auth.${store}.sign_in`, r.sign_in.status === 200 && !!cookie, r.sign_in);
  check(`auth.${store}.session_roundtrip`, r.session.data?.user?.email === email, r.session);
  report[`auth_${store}`].grant_types_supported = r.discovery.data?.grant_types_supported;
}

report.checks = checks;
const failed = checks.filter((x) => !x.ok).map((x) => x.name);
console.log(JSON.stringify(report, null, 2));
console.log(failed.length ? `RUN FAIL (${failed.length}/${checks.length}): ${failed.join(", ")}` : `RUN PASS (${checks.length}/${checks.length})`);
process.exit(failed.length ? 1 : 0);
