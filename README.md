# stellarc

The k8s of harnesses: a harness-agnostic, inert control plane for AI coding
agents. Stellarc commands harnesses; intelligence stays in the harness.

**v2 ground-up rewrite in progress.** The doctrine/ADR corpus and CONTEXT.md
were removed 2026-12-02 (velocity call); full text is preserved in git history
at `9b424e8a` — e.g. `git show 9b424e8a:docs/v2-charter.md`. v1 lives in git
history and the `replan/stellarc-groundup-rewrite` planning branch.

## Layout

- `apps/control` — Bun/TS control plane (kernel + first-party plugins)
- `apps/web` — web UI
- `crates/arclet` — Rust node daemon
- `crates/tunnel` — standalone iroh tunnel (lib + bin)
- `templates/` — seed templates
- `docs/` — spike receipts & evidence

## Development

```bash
bun install          # workspace deps
bun test             # TS tests
cargo test -p arclet -p tunnel
```
