# ADR 0023: Copy the Kaneo fork's board look

Status: **accepted** on the operator's direction (2027-01-02). Amends
[ADR 0014](./0014-stellarc-app-tanstack-db.md) only for the board page's look.

## Context

The operator rejected two new board designs: “that looks shit compared to what we have in kaneo”
and “still looks shit. why not just copy over from our kaneo fork???”

## Decision

Instead of designing “Linear-style board views”, copy the board page's markup,
classes and tokens from [the Kaneo fork](https://github.com/IEatCodeDaily/kaneo/tree/b2d3fe7fd826f2cbd5fb769ab6d8b5fc78f82a2f/apps/web).
Keep the look scoped to the board page in `apps/web` and the MIT notice with the
copy. Stellarc owns the data, behaviour and saved views. Everything else in
ADR 0014 stands.
