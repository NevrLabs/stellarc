# Env-honesty contracts — an unrecognized boolean env value fails at startup, naming the variable (NEVR-1126)

> **Status:** Pinned 2026-12-13 (NEVR-1126, from NEVR-1125 triage of the 2026-12-13 competitors scout report NEVR-1124, PR #501 — squash-merged to `dev` as `d9dbb659` at 2026-12-13T19:35:57Z after claim-level re-verification at triage). The scout's ADOPT Proposal 1, adopted as filed. Two triage precisions recorded so they are not re-litigated: (1) the class count — the strict grep (non-test, `process.env.<VAR> ===|!== "true"|"false"`, apps/ + packages/) counts **28** reads, not the report's 30 (30 with a wider grep shape; 35 with the boolean-ish `=== "1"` / `!== "off"` reads included) — the defect class and every flagship cite are exact, the count is grep-shape noise; (2) the report's "the mirrored instance sits two lines up" — `SMTP_SECURE` at `send-email.tsx:22` sits six lines above `SMTP_REQUIRE_TLS` at `:28`; the line cites themselves are exact. Seams re-read at pickup at effect/v4 `5313b98e` (the filing SHA; the strict grep reproduces exactly 28 there — the inventory below is that run).
>
> **What this is.** The pinned acceptance criteria for reading boolean environment variables — one shared parser, four laws, and the three flagship read sites converted with red-first guard plays. Unlike the node-liveness pin (NEVR-1083, open PR #487), the surfaces here already exist: the class is live in 28 verified reads, so the three flagship plays land **with** this pin (demonstrated red on the pre-conversion reads, green after — sabotage-and-revert), and the remaining 25 reads are a recorded follow-up sweep, not a re-litigation. This doc rides one new helper + three converted sites; no protocol/schema change, no new dep, no CI change, no migration.
>
> **Why now.** Paseo #13069 made the law release-grade: a boolean env value a human typo'd (`ture`) silently resolved false and dropped TLS; a whitespace-only password silently started a passwordless daemon. Both now fail at startup naming the variable. The defect class is the failure direction: a strict-equality read maps every unrecognized value onto one branch — and for a security-intent variable (`DISABLE_*`, `REQUIRE_*`, `*_TLS`), the silent branch is the *insecure* default. Stellarc carries the class today in all 28 reads: a typo on `SMTP_REQUIRE_TLS` silently drops required TLS on outbound mail (the exact Paseo defect); a typo on `DISABLE_REGISTRATION` silently re-enables registration; a typo on `SMTP_SECURE` (inverted) silently *enables* implicit TLS. Cheap to fix at one helper; expensive to discover as an incident.
>
> **How to use.** Every law is phrased testably and carries exactly one **named regression play** (house rule: one play per law; the flagship pair rides E3, the inverted mirror rides E4). Briefs for env-read conversions **quote these laws as acceptance criteria and link this doc**; they do not fork them. The sweep converts remaining sites one seam at a time; each conversion lands its site's own play or extends the nearest existing one.

Related: [scope-roots.md](./scope-roots.md) (NEVR-603 — the landed sourced-pattern reference), [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md) (NEVR-463 — the law/play house format). Sibling pin from the same scout-doc pattern: node-liveness-contracts.md (NEVR-1083, open PR #487).

## The baseline this pin protects (verified at `5313b98e`)

The strict grep — `process.env.<VAR> === "true" | !== "false" | === "false" | !== "true"`, non-test, apps/ + packages/ — counts exactly **28** reads:

| Seam | Reads |
|---|---|
| `packages/kaneo-email/src/send-email.tsx` | `:22` SMTP_SECURE (inverted), `:28` SMTP_REQUIRE_TLS, `:29` SMTP_IGNORE_TLS |
| `packages/kaneo-legacy/src/auth.ts` | `:60` DISABLE_REGISTRATION, `:62` DISABLE_PASSWORD_REGISTRATION, `:63` DISABLE_LOGIN_FORM, `:65` DISABLE_EMAIL_OTP_SIGN_IN, `:264` DISABLE_GUEST_ACCESS (inverted), `:536` CUSTOM_AUTH_PKCE (inverted) |
| `packages/kaneo-legacy/src/admin/index.ts` | `:58` DISABLE_PASSWORD_REGISTRATION (inverted), `:60` DISABLE_EMAIL_OTP_SIGN_IN (inverted), `:62` DISABLE_GUEST_ACCESS (inverted), `:84` DISABLE_REGISTRATION (inverted), `:85` DISABLE_LOGIN_FORM (inverted), `:86` KANEO_CLOUD |
| `packages/kaneo-legacy/src/utils/get-settings.ts` | `:15` SINGLE_ORG_MODE, `:16` DISABLE_REGISTRATION, `:18` DISABLE_PASSWORD_REGISTRATION, `:19` DISABLE_EMAIL_OTP_SIGN_IN, `:20` DEMO_MODE, `:37` DISABLE_GUEST_ACCESS (inverted), `:38` DISABLE_LOGIN_FORM, `:39` CUSTOM_OAUTH_AUTO_LOGIN |
| one each | `utils/check-registration-allowed.ts:28` DISABLE_REGISTRATION, `utils/is-cloud.ts:2` KANEO_CLOUD, `redis/index.ts:117` REDIS_SENTINEL_TLS, `utils/assert-public-destination.ts:83` + `plugins/generic-webhook/config.ts:67` KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS |

The failure direction is uniform: the unrecognized value falls onto the read's literal branch — `=== "true"` → false, `!== "false"` → true — and that branch is the insecure default for every security-intent name in the table. The boolean-ish reads outside the strict shape (`=== "1"`, `!== "off"`: `SLOW_BODY_CHECK`, `KANEO_DEV_HTTPS`, `AUTH_PG_CHECK`, `STELLARC_KANEO`/`STELLARC_KANEO_NATIVE`, the `KANEO_ALLOW_PRIVATE_WEBHOOK_DESTINATIONS === "1"` continuations) may ride the same helper where the value space is genuinely boolean; that is sweep work, recorded here so it is not re-derived.

**This PR converts the three flagships** — `send-email.tsx:22` (E4), `:28` (E3), `auth.ts:60` (E3) — and leaves the other 25 as the follow-up sweep (see Maintenance).

## E1 — An unrecognized boolean env value fails at startup, naming the variable

**Precedent.** Paseo #13069, "fix(server): validate relay TLS and password environment variables" (merged 2026-12-12T10:23:31Z, +170/−21, body-verified, shipped in v0.21.2, published 2026-12-13T03:22:33Z, re-pulled). The pre-fix failure mode, verbatim: `PASEO_RELAY_USE_TLS=ture` was read as `false`, overriding a persisted `useTls: true` and dropping TLS without any message; a whitespace-only `PASEO_PASSWORD` was trimmed to empty and the daemon started with no password. Both now fail at startup with a clear error naming the variable, throwing a typed `EnvConfigError` carrying the variable name and reason. OpenHands #20431, "fix(desktop): validate config/defaults.json and decouple port hint from config errors" (+578/−17, merged 2026-12-11T12:14:11Z, release-verified in v1.54.0, published 2026-12-12T19:42:56Z, re-pulled) is the same law one layer up: config parsing fails at startup naming the offending key instead of misbehaving downstream.

**The law.** Any non-empty value outside the accepted spellings — **true/false/1/0/yes/no/on/off, trimmed and case-insensitive** — throws a typed error carrying the variable name and the offending value. Unset or blank is `undefined`: the caller's default applies, never `false`-by-accident. The throw happens where the value is read — at boot, at transport construction, at first use — so the operator learns which knob failed before the insecure default takes effect.

**The seam.** One shared helper, `parseBoolEnv(name, value)` → `boolean | undefined`, in `packages/kaneo-email/src/env.ts`, exported from `@kaneo/email`. It lives there because that package is the lowest seam both converting packages share — `kaneo-legacy` already imports `@kaneo/email`, and `kaneo-email` imports nothing workspace-local — one helper, no new dependency, no import cycle. No read site re-implements the truth table.

*Regression play:* `env honesty: the truth table` — `tests/bun/env-honesty.test.ts`, E1 play: unset/blank/whitespace → `undefined`; every accepted spelling (case variants, padding) → its boolean; the Paseo typos (`ture`, `tue`, `flase`) throw `EnvConfigError` with `variable` and `value` fields, message naming the variable. Red when the helper narrows, widens, or silently defaults.

## E2 — Spellings that work keep working

**Precedent.** Paseo #13069's compatibility half: the accepted spellings "true/false/1/0/yes/no/on/off, trimmed and case-insensitive" keep working — the fix fails typos, not spellings.

**The law.** The accepted set is fixed and published in this doc; no read site narrows it independently. The published delta at the converted sites, recorded so nothing is silent: the literals `"true"`/`"false"` keep byte-exact semantics at every site (that is the acceptance bar — no behavior change for a value in the accepted set's literal core); the wider spellings (`1`/`0`/`yes`/`no`/`on`/`off`, any case, padded) resolve to their boolean meaning for the first time — previously they fell silently onto the strict-equality branch's default. That widening is the law's point, not a regression: a value a human plausibly writes parses honestly; a value nobody wrote on purpose (`ture`) fails. Any future change to the set is an edit to this doc in a PR, then the helper — never a per-site decision.

**The seam.** `parseBoolEnv`'s two `Set`s (`TRUTHY`/`FALSY`) are the set's only encoding; the doc is its publication.

*Regression play:* `env honesty: spellings that work keep working` — the E2 plays: `DISABLE_REGISTRATION=true` still disables registration (`=false` still enables it, asserted through the exported `isRegistrationDisabled`), and the email transporter constructs for accepted spellings and for unset (caller defaults stay in force). Green on the converted tree — this play guards against overcorrection: a conversion that breaks accepted spellings, or a sweep that flips a default, reddens it (proven: reverting the auth site alone reddens both DISABLE_REGISTRATION plays).

## E3 — A security-intent variable's typo fails, never silently reverts to the insecure default

**Precedent.** Paseo #13069's TLS half: the typo'd relay-TLS value didn't just misparse — it silently *dropped* TLS. The direction is the defect: a variable whose name encodes an intent (`DISABLE_*`, `REQUIRE_*`, `*_TLS`) has an insecure branch, and the strict-equality read puts every unrecognized value on it.

**The law.** A variable whose name encodes security intent is the worst instance of the class; its unrecognized value fails at startup naming the variable. `SMTP_REQUIRE_TLS=ture` must not boot a mail transporter with required TLS silently dropped; `DISABLE_REGISTRATION=tue` must not boot an instance with registration silently re-enabled.

**The seam.** The two security-intent flagships, both converted in this PR: `packages/kaneo-email/src/send-email.tsx` `requireTLS: parseBoolEnv("SMTP_REQUIRE_TLS", …) ?? false`, and `packages/kaneo-legacy/src/auth.ts` `export const isRegistrationDisabled = parseBoolEnv("DISABLE_REGISTRATION", …) ?? false` (exported as the E2 play's observable).

*Regression play:* `env honesty: fail closed on the security-intent flagships` — the E3 plays: a bare child process loads the real modules with the typo'd values; `SMTP_REQUIRE_TLS=ture` fails at transport construction and `DISABLE_REGISTRATION=tue` fails at boot, each stderr naming its variable and the offending value. Red on the pre-conversion strict-equality reads (the modules load silently — the exact Paseo shape); green after.

## E4 — Inverted reads are the same defect mirrored

**Precedent.** The scout report's own flagship observation: `secure: process.env.SMTP_SECURE !== "false"` accepts every unrecognized value as true — a typo doesn't drop TLS, it *forces* it, equally silently.

**The law.** `X !== "false"` (or `!== "true"`) is not a safer read; it is the same defect with the failure direction flipped. Inverted reads route through the same helper with the same accepted set; the site's historical default is applied at the call site (`?? default`) and holds only for unset/blank.

**The seam.** `send-email.tsx` `secure: parseBoolEnv("SMTP_SECURE", …) ?? true` — the inverted flagship, converted in this PR. The eight remaining inverted reads (`auth.ts:264,536`, `admin/index.ts:58,60,62,84,85`, `get-settings.ts:37`) convert with the sweep.

*Regression play:* `env honesty: the inverted mirror fails closed too` — the E4 play: `SMTP_SECURE=ture` fails at transport construction rather than silently enabling implicit TLS. Red on the pre-conversion inverted read (exit 0, secure: true); green after.

## Provenance line

- **Paseo #13069** — "fix(server): validate relay TLS and password environment variables", merged 2026-12-12T10:23:31Z, +170/−21, body-verified, release-grade in v0.21.2 (published 2026-12-13T03:22:33Z, re-pulled). E1/E3's precedent — the typo'd TLS value and the whitespace-only password, both now failing at startup naming the variable. E2's precedent — the accepted spellings that keep working.
- **OpenHands #20431** — "fix(desktop): validate config/defaults.json and decouple port hint from config errors", +578/−17, merged 2026-12-11T12:14:11Z, release-verified in v1.54.0 (published 2026-12-12T19:42:56Z, re-pulled). E1's second instance — config honesty at startup, naming the offending key.
- **Scout report NEVR-1124** (PR #501, squash-merged to `dev` as `d9dbb659`) **and its triage NEVR-1125** — the adoption decision and the two precisions recorded in the status block.

## Maintenance

- A law changes only by editing this doc in a PR. The accepted-spelling set changes the same way — doc first, then the helper's two `Set`s, never a per-site narrowing.
- The follow-up sweep converts the remaining 25 strict-equality reads (and the genuinely-boolean `=== "1"` / `!== "off"` reads) through `parseBoolEnv`, one seam per PR, each landing its site's play or extending the nearest one; as each lands, move it from the baseline table to a converted line beside its law.
- When a play lands, add the link beside its law (one line: play name → PR/test file). All four plays land with this pin in `tests/bun/env-honesty.test.ts`.
- The seams cited here were verified at effect/v4 `5313b98e`; line-number drift from later edits is a doc-refresh PR, not a law change.
