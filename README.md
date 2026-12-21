# Adaptive Session

Adaptive Session is an independent third-party Hevy companion with two paths: a labelled synthetic DEMO with simulated interactions, and an OAuth-connected real-data path. It is not affiliated with or endorsed by Hevy and uses no Hevy logo or assets.

**Live app:** https://20.2.82.193.sslip.io/app  
**Category:** Best Insight

**Packaging note:** This README is copied into the source submission package and the GitHub staging directory. The source workspace keeps runtime files under `oauth-backend/` and publication files under `submission/`; `repo-staging/` flattens those same files at its root for the separate GitHub push. Run the commands below from the directory containing `server.js`.

## Product

**Review** compares a selected routine with recorded workouts over 28 days. It reports Confirmed, Estimated, Ambiguous, and Unmatched workout states, page/item coverage and truncation, and metrics with their rules and limitations. Match-summary counts cover all workout records read; Selected Routine Match Share uses valid-date workouts in the review window. Only Confirmed matches contribute to metrics. Set completion counts matching exercise-template IDs and caps each exercise at its planned set count. Recorded progress abstains while mixed exercise records are not safely comparable; metrics may also be unavailable when evidence is insufficient.

**Next-session evidence (read-only, no-routine accounts).** When a connected account has no usable routine, the app does not infer one and cannot write. Instead it shows a read-only evidence card: per exercise, comparable sessions are workouts with at least one normal weighted set for the same exercise template (bodyweight and unweighted sets are excluded), with each session's date, best set, and Epley estimate shown. A call needs at least 3 comparable sessions and a latest session within 56 days; otherwise it abstains as insufficient evidence. A small increase is supported only when sessions span at least 14 days, the latest estimate is at least 5% above the mean of the previous comparable sessions, top-set reps are not lower than the prior median, and workout coverage is not truncated; the suggested step is capped at the smaller of 2.5 kg and 5% of the latest top weight. Otherwise the card says hold, which means only that this rule did not support an increase, not a safety judgement. No effort/RPE, technique, readiness, or recovery data are available, so the card cannot establish that an increase is safe or will succeed.

**Next Block** presents available proposals as individual diffs with evidence. Each item can be accepted or rejected; only accepted valid proposals enter the approved batch. Server validation may reject some accepted items while applying others; per-item results show what was applied and why any item was rejected. All valid accepted items are written together in a single routine PUT; a partial batch means some accepted items were excluded by server validation before that one PUT, not that some items were written and others failed mid-write. Before writing, the server re-reads the routine, checks its baseline, and validates bounded changes. It then reads the result back for verification and offers verified undo. An unconfirmed write outcome blocks retry until the review is refreshed. **Undo limitation: undo only works if the routine is unchanged since apply — any later edit to the routine in Hevy blocks undo.**

The current server guard allows one-rep changes and positive weight increases up to the smaller of 2.5 kg or 5%, on normal working sets. No real write occurs without explicit approval. Unlike the two Hevy MCP tools we reviewed (gCuadros/hevy-mcp and chrisdoc/hevy-mcp), which are used through an external AI client, judges can use Adaptive Session directly in the browser through Hevy OAuth, with explicit workout-match states, coverage reporting, abstention when evidence is insufficient, per-item approval, read-back verification, and undo.

The DEMO uses synthetic local data and simulates approvals, batch write-back, read-back, and undo in browser memory. It does not connect to or modify a Hevy account. The real path requires Hevy OAuth and uses the connected account's data. OAuth client secrets and tokens stay on the server; tokens are encrypted at rest with AES-256-GCM.

## Repository layout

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

Requires Node.js 20 or later. The backend has no npm dependencies. Configure your own Hevy OAuth application and environment values using `oauth-backend/.env.example`; keep secrets out of source control. Register the exact callback URI for the environment. Production requires HTTPS and a stable callback origin.

```sh
cd oauth-backend
node server.js
```

## Verification commands

```sh
cd oauth-backend
node test-backend.js
node test-diagnostic.js
node test-review.js
node test-batch.js
node test-seed.js
node test-setup.js
```

## Privacy and publication

The privacy page describes OAuth data access, server-side token storage, apply/undo records, and disconnect behavior. Privacy URL: https://kamfaichoi.github.io/adaptive-session/privacy.html Support URL: https://kamfaichoi.github.io/adaptive-session/support.html Public repository URL: https://github.com/kamfaichoi/adaptive-session Support email: caijinhui.code@gmail.com.

## Synthetic seed disclosure

The developer used their own Hevy account to seed labelled synthetic test data ([TEST-DELETE-ME]): one routine and eight workouts, to verify the review and apply/undo loop. The seeded routine has been deleted. The eight labelled synthetic workouts remain because the Hevy API and web app do not provide workout deletion. They are not real training history. Seed endpoints are disabled in production.
