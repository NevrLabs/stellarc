import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { join } from "node:path";

import {
	EnvConfigError,
	parseBoolEnv,
} from "../../packages/kaneo-email/src/env";

/**
 * NEVR-1126 — the env-honesty contracts (docs/design/env-honesty-contracts.md).
 *
 * The four laws' guard plays, red when the law is broken, green when it holds:
 *
 * - E1 play (unit truth table): the helper's accepted spellings are fixed —
 *   true/false/1/0/yes/no/on/off, trimmed, case-insensitive; unset or blank is
 *   `undefined` (caller default applies); anything else throws a typed
 *   `EnvConfigError` carrying the variable name and the offending value.
 * - E2 play (spellings that work keep working): accepted spellings keep their
 *   boolean meaning at the converted sites — `DISABLE_REGISTRATION=true`
 *   still disables registration, `=false` still enables it, and the email
 *   transporter still constructs for every accepted spelling.
 * - E3 play (fail closed at the security-intent flagships):
 *   `SMTP_REQUIRE_TLS=ture` fails at transport construction naming the
 *   variable (the Paseo #13069 defect — a typo silently dropped required
 *   TLS); `DISABLE_REGISTRATION=tue` fails at boot naming the variable (the
 *   silent re-enable of registration).
 * - E4 play (the inverted mirror): `SMTP_SECURE=ture` fails rather than
 *   silently *enabling* implicit TLS — the `!== "false"` read maps every
 *   unrecognized value onto the true branch, the same defect mirrored.
 *
 * The flagship plays load the real modules in a bare child process (no
 * SMTP, DISABLE, or AUTH variable leakage from the dev shell) — the
 * pre-conversion strict-equality reads load those modules silently, which is
 * precisely the failure the laws forbid: red before the conversion, green
 * after.
 */

const ROOT = join(import.meta.dir, "..", "..");
const SEND_EMAIL = join(ROOT, "packages/kaneo-email/src/send-email.tsx");
const AUTH = join(ROOT, "packages/kaneo-legacy/src/auth.ts");

/** Bare child env: HOME/PATH only, so each play controls exactly one variable. */
const CHILD_ENV: Record<string, string> = {
	HOME: process.env.HOME ?? "",
	PATH: process.env.PATH ?? "",
};

type Run = { status: number | null; stdout: string; stderr: string };

function runBun(code: string, env: Record<string, string>): Run {
	const result = spawnSync(process.execPath, ["-e", code], {
		cwd: ROOT,
		encoding: "utf8",
		env: { ...CHILD_ENV, ...env },
		timeout: 60_000,
	});
	return {
		status: result.status,
		stdout: result.stdout ?? "",
		stderr: result.stderr ?? "",
	};
}

/** Load a module in a bare child env — the "at startup" surface each law guards. */
function loadModule(path: string, env: Record<string, string>): Run {
	return runBun(`await import(${JSON.stringify(path)});`, env);
}

/** Load a module and print one of its exports — the keep-working observables. */
function importAndPrint(
	path: string,
	expression: string,
	env: Record<string, string>,
): Run {
	return runBun(
		`const m = await import(${JSON.stringify(path)}); console.log(${expression});`,
		env,
	);
}

const TRUTHY = ["true", "TRUE", "True", "  true  ", "1", "yes", "YES", "on"];
const FALSY = ["false", "FALSE", " false ", "0", "no", "off", "OFF"];

test("E1 play (unit truth table): accepted spellings parse, unset is undefined, typos throw EnvConfigError naming the variable", () => {
	// E1: unset or blank is undefined — the caller default applies, never
	// false-by-accident.
	expect(parseBoolEnv("X", undefined)).toBeUndefined();
	expect(parseBoolEnv("X", "")).toBeUndefined();
	expect(parseBoolEnv("X", "   ")).toBeUndefined();

	for (const spelling of TRUTHY) {
		expect(parseBoolEnv("X", spelling)).toBe(true);
	}
	for (const spelling of FALSY) {
		expect(parseBoolEnv("X", spelling)).toBe(false);
	}

	// E1: an unrecognized value throws a typed error carrying the variable
	// name and the offending value — the exact Paseo #13069 typos.
	for (const [variable, value] of [
		["SMTP_REQUIRE_TLS", "ture"],
		["DISABLE_REGISTRATION", "tue"],
		["SMTP_SECURE", "flase"],
	] as const) {
		let thrown: unknown;
		try {
			parseBoolEnv(variable, value);
		} catch (error) {
			thrown = error;
		}
		expect(thrown).toBeInstanceOf(EnvConfigError);
		const err = thrown as EnvConfigError;
		expect(err.variable).toBe(variable);
		expect(err.value).toBe(value);
		// The failure names the variable — a human typoing the value learns
		// which knob failed at startup.
		expect(err.message).toContain(variable);
		expect(err.message).toContain(value);
	}
});

test("E3 play (a): SMTP_REQUIRE_TLS=ture fails at transport construction naming the variable", () => {
	const run = loadModule(SEND_EMAIL, { SMTP_REQUIRE_TLS: "ture" });
	expect(
		run.status,
		`transport construction must fail on the typo:\n${run.stderr}`,
	).not.toBe(0);
	expect(run.stderr).toContain("SMTP_REQUIRE_TLS");
	expect(run.stderr).toContain("ture");
}, 120_000);

test("E4 play (c): SMTP_SECURE=ture fails at transport construction rather than silently enabling implicit TLS", () => {
	const run = loadModule(SEND_EMAIL, { SMTP_SECURE: "ture" });
	expect(
		run.status,
		`the inverted read must not map the typo onto true:\n${run.stderr}`,
	).not.toBe(0);
	expect(run.stderr).toContain("SMTP_SECURE");
	expect(run.stderr).toContain("ture");
}, 120_000);

test("E3 play (b): DISABLE_REGISTRATION=tue fails at boot naming the variable", () => {
	const run = loadModule(AUTH, { DISABLE_REGISTRATION: "tue" });
	expect(run.status, `boot must fail on the typo:\n${run.stderr}`).not.toBe(0);
	expect(run.stderr).toContain("DISABLE_REGISTRATION");
	expect(run.stderr).toContain("tue");
}, 120_000);

test("E2 play: spellings that work keep working — DISABLE_REGISTRATION=true still disables, =false still enables", () => {
	const disabled = importAndPrint(
		AUTH,
		'"REG_DISABLED=" + m.isRegistrationDisabled',
		{ DISABLE_REGISTRATION: "true" },
	);
	expect(
		disabled.status,
		`auth must boot with the accepted spelling:\n${disabled.stderr}`,
	).toBe(0);
	expect(disabled.stdout).toContain("REG_DISABLED=true");

	const enabled = importAndPrint(
		AUTH,
		'"REG_DISABLED=" + m.isRegistrationDisabled',
		{ DISABLE_REGISTRATION: "false" },
	);
	expect(
		enabled.status,
		`auth must boot with the accepted spelling:\n${enabled.stderr}`,
	).toBe(0);
	expect(enabled.stdout).toContain("REG_DISABLED=false");
}, 120_000);

test("E2 play: every accepted spelling constructs the email transporter; unset keeps the caller defaults", () => {
	for (const [secure, requireTls] of [
		["true", "true"],
		["false", "false"],
		["TRUE", "0"],
		["off", "no"],
	] as const) {
		const run = loadModule(SEND_EMAIL, {
			SMTP_SECURE: secure,
			SMTP_REQUIRE_TLS: requireTls,
		});
		expect(
			run.status,
			`transporter must construct for accepted spellings ${secure}/${requireTls}:\n${run.stderr}`,
		).toBe(0);
	}

	// E1's unset half at the site: no SMTP_* env at all → module loads, the
	// caller defaults (secure true, requireTLS false) stay in force.
	const bare = loadModule(SEND_EMAIL, {});
	expect(
		bare.status,
		`unset must load with caller defaults:\n${bare.stderr}`,
	).toBe(0);
}, 120_000);
