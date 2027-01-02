# Stellarc

`main` is where Stellarc is built: the Effect v4 server and app rewrite
(ADR 0012 → ADR 0014). It took over from the `effect/v4` branch, now retired, on
2026-12-22. The first version (Rust cockpit + arclet) is kept at the tag
`archive/rust-main-20261222`.

## Setup

`bun install --frozen-lockfile`. Local integration tests require PostgreSQL
15 binaries at `/usr/lib/postgresql/15/bin` (override with `PG_BIN`). The harness
creates isolated temporary clusters; do not supply a production database.

Gates: `bun run lint && bun run typecheck && bun test && bun run build`.
CI runs that lane plus the four-viewport Playwright smoke (`bun run e2e`), the
new UI's browser tests (`web-e2e`) and the additive gates — `ui-knip`, `ui-typecheck-budget`, `ui-design-contracts`,
`scope-audit`, `design-doc-lint` — in `.github/workflows/ci.yml`.

To run the tracker, the web app and its API at one address: `deploy/TRACKER.md`.

## What this branch is

The Stellarc v2 foundation — control plane, gateway, identity, the BYO-agent
node, and the UIs — built on Effect v4. The first slice was the
work-management surface of the Kaneo fork rebuilt underneath a frozen UI
(ADR 0007, ADR 0008); Stellarc is now its own app with a new UI and a one-shot
Kaneo data import (ADR 0014). The product thesis lives in `docs/ROADMAP.md`.

| Package | What |
|---|---|
| `apps/stellarc-api` | Effect control plane: HTTP API, event log, embedded sync engine (ADR 0007) |
| `apps/stellarc-worker` | Effect outbox consumer: notifications, search projection, integrations |
| `apps/stellarc-ui` | **Frozen** Kaneo-fork UI mirror (Vite SPA, ADR 0008): provenance surface, not a development target |
| `apps/web` | New Stellarc UI: TanStack Router + TanStack DB, Tailwind v4 (ADR 0014) |
| `apps/stellarc-node` | BYO-agent node: runs on the agent owner's machine, drives ACP harnesses (ADR 0011) |
| `apps/stellarc-gateway` | Stellarc Gateway deployable (ADR 0015): builds the `apps/llmgw` and `apps/toolgw` sources into one server |
| `apps/stellarc-auth` | Stellarc identity provider: Better Auth issuer, App registry (ADR 0018) |
| `apps/llmgw` | LLM gateway sources: model routing, provider adapters — gateway-internal, built via `apps/stellarc-gateway` |
| `apps/toolgw` | Tool gateway sources: operation grants, approvals, integration catalog — gateway-internal, built via `apps/stellarc-gateway` |
| `desktop/` | Tauri 2 shell around the frozen UI (`desktop:build` / `desktop:check`) |

Not in this branch yet: arclet, tunnel. They arrive as later stages of the
rewrite per `docs/v2-charter.md` and ADR 0015.

## What it is not

- Not a port of Kaneo's behaviour or data. The board page in `apps/web` copies
  its look from [IEatCodeDaily/kaneo](https://github.com/IEatCodeDaily/kaneo)
  (MIT). The behaviour, data and rest of the app are Stellarc's.
- Not a change to the frozen `apps/stellarc-ui` mirror. The board look is scoped
  to that page in `apps/web`. See ADR 0023 and `LICENSING.md` → Provenance.
- Not Kaneo's feature set. Only what the surface actually renders is
  implemented; upstream-Kaneo features the fork never surfaced are dropped.

## Doctrine that governs this branch

Read in order:

1. `docs/v2-charter.md` — D1–D19, the ratified rewrite doctrine
2. `docs/adrs/0001-rewrite-charter-doctrine.md`, `docs/adrs/0002-topology-and-stack.md`, `docs/adrs/0003-canonical-transcript-schema.md`, `docs/adrs/0004-tunnel.md`, `docs/adrs/0005-template-system.md`, `docs/adrs/0006-primitives-inventory.md` — founding ADRs (inert CP, Bun/TS + Effect-as-library, transcript schema, tunnel, templates, primitives)
3. `docs/adrs/0007-embedded-sync-engine.md` — **decision B**: Electric-protocol shape server over our event log, in-process
4. `docs/adrs/0008-frontend-stack.md` — Vite SPA, TanStack Router + DB, Base UI/shadcn, Tailwind v4
5. `docs/adrs/0009-development-workflow.md` — forge: triage → spec → implement → adversarial review → merge gate; four Playwright projects
6. `docs/adrs/0010-opentelemetry-native.md` — **OTel-native**: Effect spans/metrics/logs via `@effect/opentelemetry`, OTLP export, span assertions in tests
7. `docs/adrs/0011-byo-agent-runtime.md` — **BYO agents**: agents plugin + `stellarc-node`, ACP as the only adapter contract
8. `docs/adrs/0012-effect-strangler-kaneo.md` — Effect-native Kaneo backend, strangler migration (superseded by ADR 0014)
9. `docs/adrs/0014-stellarc-app-tanstack-db.md` — Stellarc as its own app: new `apps/web`, TanStack DB, Kaneo as a one-shot import
10. `docs/adrs/0015-apps-clients-and-arclet.md` — a foundation of apps: stellarc server + daemon, the Gateway, arclet separate
11. `docs/adrs/0016-drizzle-and-managed-app-schema.md` — Drizzle for new Stellarc-owned persistence (superseded by ADR 0022)
12. `docs/adrs/0018-stellarc-identity-provider.md` — Stellarc's own issuer, apps as relying parties
13. `docs/adrs/0020-who-may-add-apps.md` — artifact apps borrow the viewer's access; outside apps belong to one organization
14. `docs/adrs/0021-browser-sign-in.md` — browser sign-in: Stellarc Auth keeps the session, the browser keeps a key to it; lifetimes and sign-out are settings
15. `docs/adrs/0022-plain-sql-through-effect.md` — plain SQL through Effect's client; Drizzle is gone, the ledger and "no DDL by the serving role" stay
16. `docs/adrs/0023-kaneo-board-look.md` — the board page copies the Kaneo fork's look; behaviour and data stay Stellarc's
17. `docs/adrs/v1-0037-async-postgres-event-log.md`, `docs/adrs/v1-0038-independent-foundation-and-sync.md` — carried from `main` because 0007 builds on them
17. `docs/primitives-v1.md` — structural entities vs resource kinds
18. `docs/design/DESIGN_SYSTEM.md`, `docs/design/VISION.md` — the design target (not yet applied)
19. `LICENSING.md` — FSL core / Apache client split

## Working rules

- One ticket → one PR. Tickets live in the Multica project (the system of
  record); the retired forge lane's state and roster are preserved under
  `.forge/` and `tools/forge/` (ADR 0009).
- TDD with negative controls: a test that cannot fail does not count.
- Every mutation goes through the API and appends to the event log. Direct SQL
  writes are doctrine-illegal (D12) — the sync engine depends on it.
- Verify the shipped artefact: served bundle hash, real keyboard, measured DOM.
- Design changes are out of scope for the frozen surface (`apps/stellarc-ui`).
  If a pixel must move there, it is a bug in the freeze, not a feature.

## Agent-facing prose

The meta-law this repo runs on: **agent-facing prose is either enforced by a
check or irreducible — a rule that restates code is a defect.** Every
rule-shaped statement in this README, `docs/adrs/`, `docs/design/`, and
`docs/effect-v4/` is classified in
`docs/design/prose-enforcement-audit.md`; the checks that own the checkable
rules live in `tests/bun/` and run in CI. Effect v4 guidance for implementers
starts at `docs/effect-v4/EFFECT-AGENTS.md`.
