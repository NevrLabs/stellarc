/**
 * NEVR-1126 — the env-honesty contracts (docs/design/env-honesty-contracts.md).
 *
 * The one shared boolean env parser for the config seam. Lives here because
 * `@kaneo/email` is the lowest seam both converting packages share: the legacy
 * tree already imports this package, and this package imports nothing
 * workspace-local — so both `packages/kaneo-email` and `packages/kaneo-legacy`
 * route through one helper with no new dependency and no import cycle.
 *
 * Precedent: Paseo #13069 (v0.21.2) — `PASEO_RELAY_USE_TLS=ture` was read as
 * `false`, silently dropping TLS; a typo'd boolean env value must fail at
 * startup naming the variable, never resolve silently onto one branch.
 */

const TRUTHY = new Set(["true", "1", "yes", "on"]);
const FALSY = new Set(["false", "0", "no", "off"]);

/** E1: the failure a typo'd boolean env value produces — typed, carrying the
 * variable name and the offending value, so the operator learns which knob
 * failed at startup. */
export class EnvConfigError extends Error {
  readonly variable: string;
  readonly value: string;

  constructor(variable: string, value: string) {
    super(
      `Unrecognized boolean value ${JSON.stringify(value)} for environment variable ${variable}. ` +
        `Accepted spellings (trimmed, case-insensitive): true, false, 1, 0, yes, no, on, off. ` +
        `Any other non-empty value fails at startup naming the variable; unset or blank leaves the caller's default in force. ` +
        `See docs/design/env-honesty-contracts.md (E1).`,
    );
    this.name = "EnvConfigError";
    this.variable = variable;
    this.value = value;
  }
}

/**
 * Parse a boolean environment variable per the env-honesty contracts.
 *
 * - unset or blank (whitespace-only) → `undefined` — the caller's default
 *   applies, never `false`-by-accident (E1);
 * - an accepted spelling, trimmed and case-insensitive → its boolean meaning
 *   (E2 — the set is fixed and published; no read site narrows it);
 * - any other non-empty value → throws `EnvConfigError` naming the variable
 *   (E1, E3 — a typo on a security-intent variable fails, never silently
 *   reverts to the insecure default; E4 — inverted reads route through here
 *   too, so a typo no longer maps onto the true branch either).
 */
export function parseBoolEnv(
  name: string,
  value: string | undefined,
): boolean | undefined {
  const trimmed = value?.trim();
  if (trimmed === undefined || trimmed === "") return undefined;
  const normalized = trimmed.toLowerCase();
  if (TRUTHY.has(normalized)) return true;
  if (FALSY.has(normalized)) return false;
  throw new EnvConfigError(name, value as string);
}
