# Remote-node preview-URL proxying — the wrong-machine laws (NEVR-862)

> **Status:** Pinned 2026-11-28 (NEVR-862, from NEVR-859's triage of scout report NEVR-857, PR #372 → `dev` `8c354d4`; Paseo #10944 merged 2026-11-27T03:50:06Z, shipped in v0.18.0, body re-read at pin time).
>
> **What this is.** The pinned acceptance criteria for any future surface that opens or renders a URL a run on a potentially-remote node reports — the wrong-machine class, pre-registered. The v2 charter makes the node potentially remote from the reader: **D14** — nodes (arclets) are least-privilege principals on untrusted hardware and node reports are claims (`docs/v2-charter.md:61`); **D15** — partitioned nodes keep same-node autonomy while CP-authorized actions block until reconnect (`:86`). The moment any surface renders a URL an agent reported, the wrong-machine failure exists. The laws are pinned **before** that surface exists — the F4/F5/F6/C10 pre-registration pattern applied to a new lane.
>
> **How to use.** These are acceptance lines, not an implementation mandate: this doc authorizes no proxy, tunnel, or webview code — it is the standard a preview-URL surface will be reviewed against when one is proposed. Every law is phrased testably and carries exactly one **named regression play** (house rule: one play per law), stated as a play **for the surface when it exists** — nothing here is testable today, and that is the point. At implementation time each play is demonstrated **red when the law is broken, green when it holds** — sabotage-and-revert — and stays in the suite as the law's guard. Briefs for any preview-URL surface **quote these laws as acceptance criteria and link this doc**; they do not fork them.

Related: [v2-charter.md](../v2-charter.md) (D14/D15 — the remote-node seam these laws guard), [agent-view-contracts.md](./agent-view-contracts.md) and [agent-view-lifecycle-contracts.md](./agent-view-lifecycle-contracts.md) (the reader-side law packs whose surfaces would render these URLs), [steal-reject-matrix.md](../steal-reject-matrix.md) (the Paseo row: AGPL-3.0 — laws only, never code).

## The gap the laws guard (re-verified at pin time, effect/v4 `2f94d68`)

`git grep -i preview` over `apps/` hits only fork-manifest/embed tooling and stellarc-ui UI-card/drag ghosts — no preview-URL surface (the same 191 matches as at the filing head `4e8b1589`); `git grep -i tunnel` over `apps/` hits zero; `localhost` in `apps/web/src` hits exactly one line — `apps/web/src/lib/auth.ts:10`, the `VITE_API_URL` default API base, not a preview surface. **Zero agent-reported-URL rendering exists.** The guard class our gateway already owns by construction — exact-Origin at the loopback ingress (`apps/stellarc-gateway/src/main.ts:143`), pinned URL origin (`:202`), exact-Host (`:677`) — extends here the moment a URL an agent reported is rendered anywhere. Paseo hit exactly that moment with #10944 and shipped the full fix in one release; we pin the lines now, before the moment.

## The laws

**P1 — An agent-reported loopback URL never opens against the reader's machine.**
A URL a run reports — `localhost`, `*.localhost`, `127.0.0.1`, `[::1]`, or the node's own interface — routes through the owning node's authenticated channel; external links open in the system browser as today.
*Precedent:* Paseo #10944 (a) — the dead-local-tab pre-fix shape: remote `localhost` links opened dead local tabs against the desktop instead of the remote host, and a remote agent's `browser_new_tab` inspected the desktop instead of the remote host.
*Regression play (pre-registered):* `remote-preview: a remote run's localhost link opens through the node's channel` — **(a)** a chat/terminal `localhost:PORT` link in a remote-node run opens through the node's channel and the local machine observes zero connections to that port. Red when the link opens a dead local tab against the reader's machine — or worse, a live one.

**P2 — Proxy traffic rides its own channel.**
Preview/proxy traffic never shares the control stream — no head-of-line blocking of run events, terminal input, or delta frames. Admission is a short-lived, single-use ticket minted for the authenticated session and honored by the node, never a bearer credential in a URL.
*Precedent:* Paseo #10944 (b)+(c) — a dedicated secondary binary WebSocket for tunnel traffic off the control channel, and single-use 30-second tunnel tickets authenticated before session creation.
*Regression play (pre-registered):* `remote-preview: bulk tunnel traffic cannot delay the control channel, and a ticket is single-use` — while a run streams events and the terminal carries input, drive a bulk transfer through the proxy channel (a large asset, a dev-server bundle); assert run events and terminal input keep arriving at their pre-load cadence; then present a minted ticket a second time and assert the node refuses it. Red when a bulk proxy transfer head-of-line-blocks run events or terminal input, or a spent ticket is honored twice.

**P3 — Fail closed, escape named.**
A proxy that is offline, unsupported, or unverified renders an explicit state (offline / reconnecting / unsupported) and a browse-elsewhere action — never a silent local-network request. A tab waits for proxy verification before mounting its content.
*Precedent:* Paseo #10944 (e) — `resolveProxy` verification before the webview mounts, explicit update/offline/reconnecting states, and a one-click **Browse locally** escape.
*Regression play (pre-registered):* `remote-preview: killing the tunnel renders the offline state and the escape, never a local fallback` — **(b)** killing the tunnel renders the explicit offline state and the escape action, never a local fallback request. Red when the surface silently falls back to opening the URL against the reader's machine.

**P4 — The proxy dials only what the node owns.**
Cloud-metadata and link-local destinations are refused with the class named; dialing is pinned-IP against DNS rebinding; per-stream and connection backpressure is enforced.
*Precedent:* Paseo #10944 (g)+(h) — cloud-metadata and link-local destinations blocked with pinned-IP dialing against DNS rebinding, an OS socket-ownership check on the SOCKS5 port, and per-stream + connection credit backpressure (non-proxied WebRTC UDP disabled on proxied guests).
*Regression play (pre-registered):* `remote-preview: a proxied request to a metadata or link-local address is refused with the class named` — **(c)** a proxied request to `169.254.169.254` is refused with the class named; a hostname whose address changes after admission is dialed at the address verified at admission. Red when the request connects, or is refused generically without the class.

**P5 — Per-host isolation.**
Proxied sessions partition storage and cookies per remote host — a fixed local port or equivalent — so two remote hosts on the same port never share credentials, and popups inherit the opener's proxied session.
*Precedent:* Paseo #10944 (d) — per-host Chromium partitions behind a fixed loopback SOCKS5 port (`proxyBypassRules: "<-loopback>"`), no partition retargeting across reconnects, cookies isolated per remote host, OAuth popups inheriting the opener's proxied session.
*Regression play (pre-registered):* `remote-preview: two remote hosts behind the same fixed port hold disjoint cookie jars` — **(d)** two remote hosts behind the same fixed port hold disjoint cookie jars; a popup opened from one proxied session inherits its opener's partition. Red when host A's cookie is readable from host B's session, or a popup escapes the opener's proxied session.

## Sources

Paseo #10944 "Route remote workspace browser tabs through the workspace daemon" (merged 2026-11-27T03:50:06Z, +11,187/−215, shipped in v0.18.0, published 2026-11-27T09:56:22Z) — PR body fetched in full at NEVR-859's triage, re-read at pin time; the 2026-11-27 competitors scout report (NEVR-857, PR #372 → `dev` `8c354d4`) and its INDEX Paseo row; `docs/v2-charter.md` D14/D15; our gateway's standing loopback guard set (`apps/stellarc-gateway/src/main.ts:143`/`:202`/`:677` — the OpenHands #20061 class NEVR-843's triage re-verified); `docs/steal-reject-matrix.md`'s Paseo row — Paseo is AGPL-3.0, so we take the **laws, never the code**.
