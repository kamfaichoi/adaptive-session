# Adaptive Session

Adaptive Session is an independent third-party Hevy companion with two paths: a labelled synthetic DEMO with simulated interactions, and an OAuth-connected real-data path. It is not affiliated with or endorsed by Hevy and uses no Hevy logo or assets.

**Live app:** https://20.2.82.193.sslip.io/app  
**Category:** Best Insight

**Packaging note:** This README exists in two layouts of the same files. In the source workspace, runtime files live under `oauth-backend/` and publication files under `submission/`. In the public GitHub repository the same files are flattened at the repository root. Run the commands below from the directory containing `server.js` in whichever layout you have.

## The decision it is built around

One complete, reproducible example (labelled synthetic DEMO data, also in the app's 2-minute walkthrough):

- **Question:** Bench Press is prescribed 4 sets × 6–8 reps at 80 kg. Should the weight change next block?
- **Inputs:** Match Share for this DEMO snapshot: 14 of 16 planned sessions recorded in 28 days (87.5%) — the DEMO divides recorded selected-routine sessions by planned sessions (the connected-account metric uses valid-date workouts as denominator instead); a composition count either way, not adherence or effort. Bench Press: 4 Confirmed exposures, 16 of 16 planned work sets recorded; set completion caps each exercise at its planned sets, so extra sets elsewhere cannot hide a missed set. Latest two Bench sessions: 4/4 sets at 8 reps, the top of the 6–8 range, at 80 kg.
- **Decision:** One bounded proposal — Bench Press 80 → 82.5 kg, sets and reps unchanged — for the user to accept or reject. Standing Calf Raise (zero matched exposures) is held: no evidence, no proposal.
- **Sensitivity (within this DEMO comparison):** Confirmed-only evidence supports the proposal; adding Estimated matches adds Seated Cable Row without changing Bench; adding Ambiguous/Unmatched still holds Calf. The decision is unchanged under all three inclusion rules.
- **Not the production rule:** this DEMO illustrates a rep-range decision; with only four Confirmed Bench sessions, the connected-account plateau rule below would return insufficient evidence and make no proposal.
- **Reversal:** Had the latest sessions not topped the rep range, or the evidence been missing, estimated-only, or truncated, the same rule produces no proposal.

## Product

**Review** compares recorded workouts with the currently selected routine over 28 days. (Hevy does not expose past routine versions, so workouts are compared against the routine as it exists today; the app states this caveat.) It reports Confirmed, Estimated, Ambiguous, and Unmatched workout states, page/item coverage and truncation, and metrics with their rules and limitations. Matching-summary counts cover all workout records read; Selected Routine Match Share uses valid-date workouts in the review window as denominator and Confirmed selected-routine workouts as numerator. Metrics are computed from Confirmed matches only. Set completion counts matching exercise-template IDs and caps each exercise at its planned set count. Recorded progress abstains while mixed exercise records are not safely comparable; metrics may also be unavailable when evidence is insufficient.

**Next Block diagnosis rule (deterministic, no language model).** A proposal triggers for an exercise only when all of these hold, using the best normal set per session (Epley estimate) from Confirmed matches: at least 6 sessions spanning at least 21 days; best-set slope ≤ +0.5% per week; mean of the latest 3 sessions within +1.5% of the mean of the prior 3; non-best-set completion not declining (latest-3 mean non-best reps within −10% of prior-3, otherwise plateau-completion-declining and no proposal); review state ready (routine selected, no unresolved Estimated/Ambiguous matches, no truncated coverage, ≥2 Confirmed workouts in window). The proposal changes exactly one variable: +1 rep when all normal sets share a rep target below 20, otherwise a weight step capped at the smaller of 2.5 kg and 5%. A slope above +0.5% per week is classified progressing and yields no proposal; too little or unresolved evidence yields maintain, no write. The rule is a heuristic signal, not a coaching or medical judgement.

**Next-session evidence (read-only, no-routine accounts).** When a connected account has no usable routine, the app does not infer one and cannot write. Instead it shows a read-only evidence card: per exercise, comparable sessions are workouts with at least one normal weighted set for the same exercise template (bodyweight and unweighted sets are excluded), with each session's date, best set, and Epley estimate shown. A call needs at least 3 comparable sessions and a latest session within 56 days; otherwise it abstains as insufficient evidence. A small increase is supported only when sessions span at least 14 days, the latest estimate is at least 5% above the mean of the previous comparable sessions, the latest estimate is not below the immediately previous comparable session, top-set reps are not lower than the prior median, and workout coverage is not truncated; the suggested step is capped at the smaller of 2.5 kg and 5% of the latest top weight. Otherwise the card says hold, which means only that this rule did not support an increase, not a safety judgement; a hold caused by truncated coverage is labelled as an evidence problem. No effort/RPE, technique, readiness, or recovery data are available, so the card cannot establish that an increase is safe or will succeed.

**Next Block** presents available proposals as individual diffs with evidence. Each item can be accepted or rejected; only accepted valid proposals enter the approved batch. Server validation may reject some accepted items while applying others; per-item results show what was applied and why any item was rejected. All valid accepted items are written together in a single routine PUT; a partial batch means some accepted items were excluded by server validation before that one PUT, not that some items were written and others failed mid-write. Before writing, the server re-reads the routine, checks its baseline, and validates bounded changes. It then reads the result back for verification and offers verified undo. An unconfirmed write outcome blocks retry until the review is refreshed. **Undo limitation: undo only works if the routine is unchanged since apply — any later edit to the routine in Hevy blocks undo, and disconnecting deletes the snapshots undo depends on.**

The current server guard allows one-rep changes and positive weight increases up to the smaller of 2.5 kg or 5%, on normal working sets. No real write occurs without explicit approval.

**Differentiation, stated narrowly.** Two public Hevy MCP projects (gCuadros/hevy-mcp and chrisdoc/hevy-mcp, as checked 2026-12-18) already offer training analytics and routine modification through an external AI client with client-mediated confirmations. Adaptive Session does not claim analytics, updates, approval, or OAuth are individually unique; its distinction is the integrated, inspectable decision process — explicit match states and exclusions, a stated deterministic diagnosis rule, bounded per-item diffs, read-back verification, and guarded undo — in a dedicated browser app.

The DEMO uses synthetic local data and simulates approvals, batch write-back, read-back, and undo in browser memory. It does not connect to or modify a Hevy account. The real path requires Hevy OAuth and uses the connected account's data. OAuth client secrets and tokens stay on the server; tokens are encrypted at rest with AES-256-GCM.

## Repository layout

Source workspace layout (the public repository flattens the same files at its root):

```text
oauth-backend/
  app.html             # Product UI: synthetic DEMO and real OAuth Review/Next Block views
  server.js            # OAuth server, review/matching/metrics, bounded apply-batch, read-back, undo
  test-backend.js      # OAuth and backend behavior checks
  test-diagnostic.js   # Diagnosis rule checks
  test-review.js       # Review, matching, coverage, and metric checks
  test-batch.js        # Batch proposal validation and apply/undo checks
  test-seed.js         # Synthetic seed flow checks
  test-setup.js        # One-time setup flow checks
  seed-test-data.js    # Labelled test-data helper
  DESIGN.md            # Backend design notes
  Dockerfile           # Container build
  render.yaml          # Example deployment blueprint
  .env.example         # Environment variable names and placeholders
submission/
  INTAKE-COPY.md       # Intake copy and product disclosures
  README.md            # Repository overview
  SCREENSHOTS.md       # Screenshot plan
  SUBMISSION-CHECKLIST.md
  privacy.html
  support.html
```

## Run locally

Requires Node.js 20 or later. The backend has no npm dependencies. Configure your own Hevy OAuth application and environment values using `.env.example` (in `oauth-backend/` in the source layout); keep secrets out of source control. Register the exact callback URI for the environment. Production requires HTTPS and a stable callback origin.

```sh
# from the directory containing server.js
node server.js
```

## Verification commands

```sh
# from the directory containing server.js
node test-backend.js
node test-diagnostic.js
node test-review.js
node test-batch.js
node test-seed.js
node test-setup.js
```

## Privacy and publication

The privacy page describes OAuth data access, server-side token storage, apply/undo records, and disconnect behavior (disconnect deletes apply/undo snapshots, so it also removes the ability to undo those applies; it does not reverse routine changes already written). Privacy URL: https://kamfaichoi.github.io/adaptive-session/privacy.html Support URL: https://kamfaichoi.github.io/adaptive-session/support.html Public repository URL: https://github.com/kamfaichoi/adaptive-session Support email: caijinhui.code@gmail.com.

## Synthetic seed disclosure

The developer used their own Hevy account to seed labelled synthetic test data ([TEST-DELETE-ME]): one routine and eight workouts, to verify the review and apply/undo loop through the real API. The seeded routine has been deleted; the eight labelled synthetic workouts remain in that account. They are synthetic API test records, not real training history. Seed endpoints are disabled in production.
