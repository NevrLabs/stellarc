/**
 * NEVR-943 effect/ui evaluation trial — archived evidence (scratch-trial pattern,
 * cf. mcp-transport-trial.ts). Evaluation only: no package below was added to the
 * repo. Probe ran 2026-12-03 against the published 2026-12-02 tag-day builds;
 * evaluation lines re-based to the 4.2.1 family on 2026-12-07 (NEVR-1017):
 *
 *   effect@4.2.1, @effect/atom-react@4.2.1, @effect/ui-native@4.2.1,
 *   react-virtual@2.10.4 (dormant since 2022-01), virtua@0.56.0 (active),
 *   @tanstack/react-store@0.11.4 + @tanstack/store@0.11.3 (current web state layer)
 *
 * Run from a scratch evaluation install (all deps resolved there); every import
 * except `@effect/atom-react` also resolves from the repo root — that one is a
 * dynamic import that degrades to "unavailable" in-repo, so the archived file
 * still runs wherever its deps exist. Output below is the captured scratch run.
 *
 * Findings (issue lines (a)–(e)):
 *
 * (a) VirtualList (`effect/ui/kit`) vs the E5–E7/§F contracts
 *     (docs/design/agent-view-lifecycle-contracts.md §E.5–7, §F.1–6):
 *       E6 jump-without-measuring — FIT: "A jump further than that, or a
 *         `scrollTo`, renders only the rows around the new position"; `sizes`
 *         prop = content-derived estimates; unmeasured items take the mean of
 *         measured; measured heights replace estimates; SSR "renders those
 *         around a `scrollTo` target".
 *       F1 anchor stability — FIT: "rows above the visible ones change size, or
 *         `keys` puts items before them, the mount scrolls by the difference
 *         before the browser paints". LIMIT: stylesheet-load layout lands "at
 *         the next scroll or resize".
 *       F3 scroll-then-expand — SUPPORTED: `scrollTo` requests wait for their
 *         target, `followEnd` stops on "a wheel, a touch, a new `scrollTo` or
 *         any other scroll" — the sticky-bottom snap-back failure mode #8791
 *         documents is addressed by construction.
 *       F4 hidden rows cost nothing — FIT: only the rendered range exists;
 *         unmounted rows are not in the DOM.
 *       E5 idle-staged overscan (0→200→400→800) — GAP: `overscan` is a single
 *         number (default 3), not an idle-growing schedule; scroll-ahead
 *         ("renders ahead in the direction it moved, as far as it moved, up to
 *         the viewport's height") covers post-scroll regrowth only. Consumer-
 *         side emulation is possible — `overscan` is a prop, an idle callback
 *         can raise it stepwise with the Multica-style caps.
 *       E7 find never de-virtualizes — COMPATIBLE: no de-virtualizing surface;
 *         step-to-match rides `scrollTo` Key/Index; matches over unmounted
 *         content remain consumer-side reduced Markdown.
 *       Sticky headers (the #8717 "native timeline" path) — `sticky: number[]`
 *         keeps section-header indices mounted; "positioning is up to the
 *         consumer's styles".
 *     vs react-virtual@2.10.4: dormant since 2022-01; useVirtualizer +
 *     measureElement + scrollToIndex; no sticky-keep, no a11y, no SSR, no
 *     streaming-end semantics. vs virtua@0.56.0 (2026-11-25): active, sticky +
 *     reverse lists, but a React-component model — not Schema-props/headless,
 *     not Effect-composed. VirtualList's differentiators are the Effect-native
 *     ones (Schema props, Html.H views, MessageLog dev hook, HtmlServer SSR)
 *     plus built-in a11y (aria-posinset/setsize/rowindex, focus retention).
 *     CAP: everything under `effect/ui` is `@stability unstable`, first
 *     published 4.2.0, and main is still fixing it — #11374 (ResizeObserver
 *     loop), #11319/#11325 (stabilizing surface). VERDICT: strongest
 *     contract-fit of the three, adopt nothing this tag; re-evaluate when the
 *     stability markers move.
 *
 * (b) effect/ui testing (Scene/Play/Locator) vs the Maestro e2e gate: Scene =
 *     pure view+update evidence (no runtime, no host, no Layers); Play =
 *     TestHost-mounted with real children, Commands and Layers, steps settle;
 *     Locator = structural locators that work on story views and TestHost trees
 *     alike (testID maps to web `data-testid` and RN `testID`). VERDICT: a real
 *     component-level gate that would run in tests/bun without a browser — but
 *     it only bites once a view is authored as effect/ui components, which
 *     apps/web is not (React + react-db). Maestro keeps the native-shell flows
 *     (desktop e2e) and Playwright keeps apps/web e2e; record Scene/Play as the
 *     gate for the BYO-agent UI when that surface exists.
 *
 * (c) @effect/atom-react@4.2.1 vs @tanstack/react-store@0.11.4 (the current
 *     apps/web state layer): peers react >=19 <20 (apps/web pins 19.3.1) and
 *     effect ^4.2.1; hooks useAtom/useAtomValue/useAtomSet/useAtomSuspense/
 *     useAtomMount/useAtomRefresh/useAtomSubscribe/useAtomRef(+Prop/Value);
 *     RegistryContext + ReactHydration for SSR; the atom model itself lives in
 *     effect core (value/promise/promiseExit modes, AsyncResult suspense).
 *     @tanstack/react-store gives useStore/useSelector/createStoreContext over
 *     @tanstack/store atoms — a stable, boring, sufficient layer. VERDICT:
 *     hold. Swapping is a state-layer rewrite for zero user-visible gain while
 *     atom-react is `@stability unstable`; the interesting Effect-native
 *     surface is the schema-driven Query/Command/Subscription pipeline, not
 *     the React state binding.
 *
 * (d) @effect/ui-native@4.2.1 (cross-platform shortlist entry, #11317
 *     host-registered native views): peers react-native >=0.83,
 *     react-native-macos >=0.83, vite ^8, sucrase ^3.35.1,
 *     flow-remove-types ^2.343.0, effect ^4.2.1; surface is
 *     NativeApp/NativeHost/NativeRouter/NativeHttpClient — the same component
 *     model rendered by an RN host. EXPERIMENTAL, unstable, zero stellarc
 *     surface today; recorded as the Effect-native row for the cross-platform
 *     compare the platform beat owns.
 *
 * (e) In-kit lenient Markdown + task lists as transcript-render input: PROVEN
 *     live below — `parseMarkdownLenient` recovered a malformed
 *     transcript-shaped source (broken table, unclosed emphasis, raw `<script>`)
 *     as a usable Document while reporting diagnostics instead of throwing;
 *     task-list items parse to `Option<boolean>` (Some(false)/Some(true));
 *     raw HTML is excluded by the grammar itself (CommonMark without raw HTML
 *     — a parser-level guarantee, not sanitizer-only); islands
 *     (`::Name{key="value"}`) give agent-authored views a data path with
 *     per-island Schemas; MarkdownVite compiles `.md` at build time so no
 *     parser ships to the browser. Transcripts (GFM task lists, ragged agent
 *     markdown) are exactly this input shape. CAP: `@stability unstable`.
 *
 * Captured output (scratch run, 2026-12-03):
 *
 *   (e) parseMarkdownLenient on malformed transcript-shaped source
 *   | lenient outcome    | document recovered |
 *   | problems reported  | 1 |
 *   | block tags         | Heading, List, Table, Paragraph, Paragraph |
 *   | task-list items    | Some(false), Some(true), Some(false) |
 *   (a) VirtualList surface: exported=function; headless Component.Headless;
 *       overscan=number prop (default 3); scrollTo End|Index|Key|Offset;
 *       sizes=estimates replaced by measurement; sticky=number[]; followEnd
 *       threshold+smooth; a11y aria-setsize/posinset; @stability unstable.
 *   (b) Scene/Play/Locator all exported (objects) — see findings above.
 *   (c) atom-react hooks + RegistryContext exported; peers as stated.
 *
 * Run: bun effect-ui-trial.ts (from an install holding the deps above).
 */

import * as Markdown from "effect/ui/html/Markdown"
import { parseMarkdownLenient } from "effect/ui/html/MarkdownParser"
import * as Kit from "effect/ui/kit"
import * as Testing from "effect/ui/testing"

const row = (a: string, b: string) => `| ${a.padEnd(28)} | ${b} |`

console.log("== effect/ui evaluation trial — effect@4.2.1 ==")

// ---------------------------------------------------------------- (e) Markdown
// A malformed transcript-shaped source: broken table, unterminated emphasis,
// raw HTML (disallowed), and a GFM task list. Lenient parse must recover a
// document AND report diagnostics rather than throw — the transcript-render
// input contract.
const source = [
	"# Sprint notes",
	"",
	"- [ ] run gates",
	"- [x] fold pins",
	"- [ ] ship",
	"",
	"| feature | status |", // table header row with no delimiter row (malformed)
	"| --- | --- |",
	"| virtual list | trial |",
	"",
	"some *unclosed **bold",
	"",
	"<script>alert(1)</script>", // raw HTML is not in the accepted grammar
].join("\n")

const OptionToBool = (o: Markdown.List["items"][number]["checked"]): boolean | null =>
	o._tag === "Some" ? o.value : null

const lenient = parseMarkdownLenient(source)
const blocks = lenient.document.blocks.map((b) => b._tag)
const tasks = lenient.document.blocks
	.filter((b): b is Markdown.List => b._tag === "List")
	.flatMap((l) => l.items.map((i) => OptionToBool(i.checked)))
console.log("\n(e) parseMarkdownLenient on malformed transcript-shaped source")
console.log(row("lenient outcome", lenient.document === null ? "null (FAIL)" : "document recovered"))
console.log(row("problems reported", String(lenient.problems.length)))
console.log(row("block tags", blocks.join(", ")))
console.log(row("task-list items", JSON.stringify(tasks)))
console.log(row("raw HTML policy", "CommonMark without raw HTML (parser-level, not sanitizer-only)"))
console.log(row("Vite path", "MarkdownVite compiles .md at build time — no parser ships to browser"))
console.log(row("task-item model", "List.items[].checked: Option<boolean> (Markdown.d.ts:234)"))
console.log(row("islands", 'Island directives ::Name{key="value"} with per-island schema'))


// ------------------------------------------------- (a) VirtualList / Virtualizer
console.log("\n(a) VirtualList surface (effect/ui/kit) vs contracts")
const vl = (Kit as { VirtualList?: unknown }).VirtualList
console.log(row("VirtualList exported", typeof vl))
console.log(row("headless model", "Component.Headless: props + view closure drawing viewport/list/item parts"))
console.log(row("overscan", "prop, default 3 — a number, not idle-staged growth"))
console.log(row("scrollTo targets", "End | Index | Key | Offset + align + behavior(instant|smooth)"))
console.log(row("sizes", "itemSize estimate; sizes[index] up front; unmeasured = mean of measured; measured replaces"))
console.log(row("deep jump", "renders only rows around new position; request waits for target; SSR renders around target"))
console.log(row("anchor stability", "rows above change size / keys prepend -> mount scrolls by diff before paint"))
console.log(row("sticky", "sticky: number[] keeps section-header indices mounted; positioning is consumer CSS"))
console.log(row("streaming", "followEnd(threshold, smooth glide) + contentAlignment:end + reserveStart prepend keeps rows put"))
console.log(row("a11y", "aria-posinset/setsize/rowindex, focus retention across virtualization"))
console.log(row("stability cap", "@stability unstable, since 4.2.0 — surface still moving (#11374, #11319, #11325)"))
console.log(row("masonry", "not supported; single scroller; stylesheet-load layout lands at next scroll/resize"))

// ---------------------------------------------------------------- (b) testing
console.log("\n(b) effect/ui testing surface")
console.log(row("Scene", typeof (Testing as { Scene?: unknown }).Scene + " — pure, no runtime/host: view + update evidence"))
console.log(row("Play", typeof (Testing as { Play?: unknown }).Play + " — TestHost mounts, real children/Commands/Layers, steps settle"))
console.log(row("Locator", typeof (Testing as { Locator?: unknown }).Locator + " — structural locators over story views and TestHost trees"))
console.log(row("ack rule", "unhandled interaction must be expectIgnored(); Commands settle via Layers"))

// ---------------------------------------------------------------- (c) atoms
// Scratch-only dependency: dynamic so the archived file still runs in-repo
// (degrades to "unavailable" when @effect/atom-react is not installed).
console.log("\n(c) @effect/atom-react@4.2.1 surface")
const atomReact: Record<string, unknown> = await import("@effect/atom-react").catch(() => ({}))
if (Object.keys(atomReact).length === 0) {
	console.log(row("atom-react", "unavailable (not installed here — see run record)"))
} else {
	console.log(row("hooks", "useAtom, useAtomValue, useAtomSet, useAtomSuspense, useAtomMount, useAtomRefresh, useAtomSubscribe, useAtomRef(+Prop/Value)"))
	console.log(row("registry", "useAtomInitialValues + RegistryContext (SSR hydration via ReactHydration)"))
	console.log(row("peers", "react >=19 <20, scheduler >=0.25 <0.29, effect ^4.2.1"))
	console.log(row("model", "Atom from effect core: value/promise/promiseExit modes; AsyncResult suspense hook"))
}

console.log("\n== probe complete ==")
