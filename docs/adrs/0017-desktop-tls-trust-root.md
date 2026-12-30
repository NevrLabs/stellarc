# ADR 0017: Desktop TLS trust root — rustls-platform-verifier over webpki-roots

Status: **accepted** (2026-12-01; adopted at the NEVR-913 triage of the
2026-12-01 cross-platform-ui scout report — NEVR-912, PR #395, squash-merged
to `dev` as `ec509f7` — as that report's Proposal 2, with the adjudication its
brief deferred to the owner recorded here). Applies to the `effect/v4`
lineage and binds the v4→dev desktop reconciliation. **Override window:** the
owner may override this decision until the v4→dev desktop reconciliation
vehicle dispatches; after that, any change to the desktop trust root requires
a superseding ADR.

## Context

The finding comes from the 2026-12-01 scout run (cross-platform-ui beat; the
report lives on `dev`, `docs/scout/2026-12-01-cross-platform-ui.md`) and was
re-verified at triage and again at pickup: both trees' `desktop/Cargo.toml`
and `desktop/Cargo.lock` compared at dev `036ab729` (`desktop/` unchanged
through the report's merge `ec509f7`) and effect/v4 `19ba93c1` (the branch
HEAD, PR #384).

- **The manifests differ by exactly one dependency line** — line 15 on both
  trees:

  | tree | `desktop/Cargo.toml` line 15 |
  |---|---|
  | dev | `reqwest = { version = "0.12", default-features = false, features = ["blocking", "rustls-tls"] }` |
  | effect/v4 | `reqwest = { version = "0.13", default-features = false, features = ["blocking", "rustls"] }` |

  Both stacks run rustls underneath; the trust root differs. dev's 0.12
  `rustls-tls` row resolves **webpki-roots** (Mozilla's root bundle, frozen
  at build time); v4's 0.13 `rustls` row resolves **rustls-platform-verifier**
  (the OS trust store, platform-native verification). One manifest line is a
  whole trust-root strategy.

- **The full-lock compare (name-set + version-set, not just the tauri
  family):** dev resolves 419 unique crate names (456 lock rows), v4 430
  (470 rows). dev-only **6**: `defmt`, `defmt-macros`, `defmt-parser`, `ryu`,
  `serde_urlencoded`, `webpki-roots 1.0.9`. v4-only **17**:
  `rustls-platform-verifier 0.7.1` (with `rustls-platform-verifier-android`),
  `rustls-native-certs`, `webpki-root-certs`, `aws-lc-rs 1.19.0`, `aws-lc-sys`,
  `cmake`, `jni-macros`, `schannel`, `security-framework`,
  `security-framework-sys`, `openssl-probe`, `fs_extra`, `jobserver`,
  `link-section`, `simd_cesu8`, `utf_types` — 23 crate-set rows in total. On
  the shared names the report counts 71 version rows; the raw per-crate parse
  counts 74 with multi-version rows included — uniformly v4-newer (jiff
  0.2.38→1.0.2, toml 1.1.8→1.2.2, uuid 1.28.0→1.29.3, brotli 9.0.0→9.1.3
  spot-checked).

- **A feature-unification nuance the report missed:** dev's lock carries a
  second reqwest row — **0.13.5, indirect** (pulled by tauri 2.13.0) — with
  the same checksum as v4's 0.13.5 row but a **TLS-less dependency set** (26
  entries, zero rustls / native-tls / webpki / quinn). v4's single 0.13.5 row
  resolves hyper-rustls + rustls + rustls-pki-types + rustls-platform-verifier
  + quinn. Same version, different posture — the fork is not only "which
  major" but "which features unify under it".

- **The tauri-family pins are unaffected.** The beat's 18-pin family is
  identical on both trees — 18/18, zero diffs — and at crates.io max_stable
  (re-probed 2026-12-01): tauri 2.13.0, tauri-runtime 2.13.0,
  tauri-runtime-wry 2.13.0, tauri-build 2.8.0, tauri-macros 2.8.0,
  tauri-plugin 2.8.0, tauri-utils 2.11.0, tauri-winres 0.3.7, wry 0.58.2,
  tao 0.38.0, muda 0.22.0, tray-icon 0.27.0, tauri-plugin-shell 2.6.0,
  tokio 1.54.1, gtk 0.19.0, glib 0.22.11, soup3 0.9.0, webkit2gtk 3.0.0. The
  fork lives underneath the family the beat compares — which is why the
  family-scoped compares never saw it.

## Decision

The desktop shell's outbound TLS trust root is the **OS trust store, via
rustls-platform-verifier** — the effect/v4 shape.

1. At the v4→dev desktop reconciliation, both trees pin one desktop posture:
   `reqwest = { version = "0.13", default-features = false, features =
   ["blocking", "rustls"] }`.
2. **webpki-roots and the other five dev-only crate rows retire at the fold**
   — they exist on dev only as reqwest 0.12's resolution.
3. No new dependency: reqwest is already a direct dependency of
   `desktop/Cargo.toml` on both trees; this reconciles majors and names the
   posture.

The reasoning:

1. The desktop shell talks to **user-configured remotes** (the
   [v2 charter](../v2-charter.md); [ADR 0002](0002-topology-and-stack.md)
   topology; [ADR 0011](0011-byo-agent-runtime.md) BYO-agent runtime).
   Outbound TLS trust for remotes the user chose must follow the **OS trust
   store**: enterprise and managed PKI works, user-installed CAs for
   self-hosted remotes work, root rotations are absorbed by OS updates
   instead of waiting for the next app release, and revocation and policies
   get platform-native verification. rustls-platform-verifier is exactly this
   shape.
2. webpki-roots is the hermetic-reproducibility choice — Mozilla's bundle
   frozen at build time. For outbound TLS to remotes we do not control, that
   is the wrong trade: a stale root set breaks remotes after a root rotation
   until the next app release, and enterprise/user PKI is invisible to it.
3. The v4 tree already carries the shape and is green with it — every real
   gate green at `19ba93c1` (PR #384's checks; the standing exemptions are
   named in the gate below). The v4→dev reconciliation lands it without a
   second migration.

## Consequences

- **Accepted, named costs:** the aws-lc-rs / aws-lc-sys + cmake build chain
  (`cmake`, `fs_extra`, `jobserver`, `link-section` ride aws-lc-sys's
  build), the 17 platform-facing crate rows added to the desktop lock, and
  reqwest 0.13's `rustls` feature set (the 0.13.5 row resolves hyper-rustls,
  rustls, rustls-pki-types, rustls-platform-verifier and quinn).
- **The reconciliation gate.** The v4→dev desktop reconciliation vehicle
  must meet all three lines, pre-registered here:
  1. Both trees' `desktop/Cargo.toml` pin the same reqwest major and feature
     set, and the reconciliation PR body names the trust-root strategy as a
     decision referencing this ADR — never a transitive side effect.
  2. The full-lock name-set + version-set compare dev↔v4 shows zero
     crate-set diffs and zero version diffs outside the fold's intended rows
     (the beat's parity check is full-lock from 2026-12-01 forward).
  3. Every real gate green (the standing absent-secret bundle-signed pair
     excepted; maestro skipped = standing).
- **Override window and supersession.** Until the v4→dev desktop
  reconciliation vehicle dispatches, the owner may override this decision.
  After that, any change to the desktop trust root requires a superseding
  ADR.
- **This record is docs-only.** No manifest, lock, app-code or CI change
  rides it. The manifest+lock reconciliation itself rides the v4→dev desktop
  reconciliation vehicle whenever that lands; this ADR is the decision that
  vehicle must name.
