/**
 * FD1 — the failure-diagnostics ingest sanitizer
 * (docs/design/failure-diagnostics-contracts.md, law FD1).
 *
 * The runner embeds a raw child-stderr tail into every failure message it
 * builds (`runner.ts` harness-exit and protocol-failure sites); the plane
 * then stores `failure_message` as-is, so whatever those sites emit is the
 * error text of every surface that renders it. This module is the ONE place
 * that text is cleaned — at ingest, before it is stored — never per-surface,
 * never client-side.
 *
 * Order is the contract: WHOLE ANSI sequences are stripped first, and only
 * then are leftover control bytes dropped. Reversing that order would eat
 * the ESC of a sequence and orphan its body (`[2m`) where no sequence
 * matcher can see it — the exact fragment the law forbids. Within the
 * sequence matchers, an OSC (or DCS/SOS/PM/APC string) stops at its OWN
 * terminator, never the last terminator in the string, so literal text
 * between two sequences — `[5m]` between a hyperlink's open and close —
 * survives. Bracket text with no ESC in front of it is literal text and is
 * kept. A sequence the harness died mid-write (no final byte, no
 * terminator) is consumed to the end of the string rather than left behind.
 */

/** CSI: `ESC [` <params 0x30–0x3F> <intermediates 0x20–0x2F> <final 0x40–0x7E>.
 * The final byte is optional so a mid-write death (no final byte yet) is
 * still consumed whole. SGR (`ESC[2m`), cursor moves, DECSET — all CSI. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI matchers are control sequences by definition — this module exists to strip them (FD1)
const CSI = /\x1b\[[0-9;:<=>?]*[ -/]*[@-~]?/g;

/** OSC (window title, hyperlinks, …): `ESC ]` <body> <BEL | ST (ESC \)>. The
 * body class stops at the FIRST BEL/ESC/ST, so the match ends at the
 * sequence's own terminator; an absent terminator consumes to end-of-string
 * instead of swallowing the next sequence's terminator. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI matchers are control sequences by definition — this module exists to strip them (FD1)
const OSC = /\x1b\][^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?/g;

/** DCS / SOS / PM / APC string sequences: like OSC, but only ST (or BEL,
 * tolerated) closes them. Same own-terminator, missing-terminator-to-end
 * semantics. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI matchers are control sequences by definition — this module exists to strip them (FD1)
const STRING_SEQ = /\x1b[PX^_][^\x07\x1b\u009c]*(?:\x07|\x1b\\|\u009c)?/g;

/** Charset designations: `ESC ( B` and kin — the intermediate is eaten with
 * its final byte so no stray body character remains. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI matchers are control sequences by definition — this module exists to strip them (FD1)
const CHARSET = /\x1b[()*+][\x30-\x7e]/g;

/** Two-character escapes (ESC 7, ESC 8, ESC M, ESC = …): the catch-all after
 * the specific matchers, so an unknown ESC escape still loses both bytes. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI matchers are control sequences by definition — this module exists to strip them (FD1)
const ESCAPE_2 = /\x1b[\x20-\x7e]/g;

/** Stream artifacts: every other C0 control byte plus DEL and the C1 range —
 * carriage returns from progress redraws, backspaces, NULs. Tab and newline
 * are text, not artifacts, and stay. Runs LAST, after the sequence matchers
 * that are the only thing keeping their bodies intact. */
// biome-ignore lint/suspicious/noControlCharactersInRegex: ANSI matchers are control sequences by definition — this module exists to strip them (FD1)
const CONTROL = /[\x00-\x08\x0b-\x1f\x7f\u0080-\u009f]/g;

/** Strip ANSI/control escape sequences and stream artifacts from a failure
 * diagnostic at the moment it enters the system. Whole sequences first
 * (OSC ending at its own terminator), control bytes after; literal bracket
 * text such as `[5m]` survives. */
export function sanitizeFailureDiagnostics(input: string): string {
	return input
		.replace(OSC, "")
		.replace(STRING_SEQ, "")
		.replace(CHARSET, "")
		.replace(CSI, "")
		.replace(ESCAPE_2, "")
		.replace(CONTROL, "");
}
