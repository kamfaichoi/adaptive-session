# Adaptive Session — Hevy Labs intake copy

## App name
Adaptive Session

## Category
Best Insight

## Live app
https://20.2.82.193.sslip.io/app

## One-line pitch
Adaptive Session compares a selected Hevy routine with recorded workouts in a 28-day Review, shows workout-match states, data coverage, and rule-based metrics (including when it abstains), then offers per-item Next Block proposals that you can accept or reject before an approved batch is written, read back, and made undoable.

## Short description
Adaptive Session makes training execution easier to inspect. Review compares a selected routine with logged workouts over 28 days, reports Confirmed, Estimated, Ambiguous, and Unmatched states, shows coverage and metric rules, and abstains when evidence is not comparable. Next Block presents individual proposed changes with diffs, accept/reject controls, and an approved batch write with read-back verification and undo. Unlike the two Hevy MCP tools we reviewed (gCuadros/hevy-mcp and chrisdoc/hevy-mcp), which are used through an external AI client, judges can use Adaptive Session directly in the browser through Hevy OAuth, with explicit workout-match states, coverage reporting, abstention when evidence is insufficient, per-item approval, read-back verification, and undo.

## Long description
Adaptive Session is an independent third-party companion for reviewing planned versus recorded training and considering bounded next-block changes. It is not affiliated with or endorsed by Hevy and does not use Hevy logos or branding assets.

The app has two clearly separated tracks:

1. **DEMO — synthetic data.** The demo uses fabricated, locally held examples. Its approvals, batch write-back, read-back checks, and undo are simulated in browser memory; it does not access or change a Hevy account. Synthetic and simulated labels remain visible in the demo.
2. **Real — OAuth-connected Hevy data.** After you connect through Hevy OAuth, the server reads workouts and routines and presents the real account track. OAuth credentials and tokens stay server-side. The app does not present synthetic demo data as a real account result.

### A. Review: plan versus actual

Review covers a 28-day window for a selected routine. It lists workout matching states—**Confirmed**, **Estimated**, **Ambiguous**, and **Unmatched**—with the basis for each match. Matching-summary counts cover all workout records read; Selected Routine Match Share uses only valid-date workouts in the review window. Only Confirmed matches contribute to metrics; Estimated and Ambiguous matches require confirmation. Coverage reports the number of workout and routine records read, page counts, and whether collection limits truncated the results.

Review shows Selected Routine Match Share, set completion, comparable volume trend, and recorded progress with each metric's rule and limitations. Selected Routine Match Share means confirmed selected-routine workouts divided by valid-date workouts in the window; it is not calendar adherence. Set completion counts recorded normal sets only for exercise-template IDs in the routine and caps each exercise at its planned set count. Recorded progress currently abstains because mixed exercise records are not safely comparable. Other values can also be unavailable when there is not enough evidence.

**Next-session evidence (read-only, no-routine accounts).** When a connected account has no usable routine, the app does not infer one and cannot write. Instead it shows a read-only evidence card: per exercise, comparable sessions are workouts with at least one normal weighted set for the same exercise template (bodyweight and unweighted sets are excluded), with each session's date, best set, and Epley estimate shown. A call needs at least 3 comparable sessions and a latest session within 56 days; otherwise it abstains as insufficient evidence. A small increase is supported only when sessions span at least 14 days, the latest estimate is at least 5% above the mean of the previous comparable sessions, top-set reps are not lower than the prior median, and workout coverage is not truncated; the suggested step is capped at the smaller of 2.5 kg and 5% of the latest top weight. Otherwise the card says hold, which means only that this rule did not support an increase, not a safety judgement. No effort/RPE, technique, readiness, or recovery data are available, so the card cannot establish that an increase is safe or will succeed.

### B. Next Block: review and apply proposals

When Review has sufficient evidence and the rule-based diagnosis yields a proposal, Next Block shows a per-item diff and supporting evidence. You can accept or reject each proposal. Only accepted proposals are included in the batch. The server re-reads the selected routine, checks the preview baseline, validates each allowed change, and writes the valid accepted changes. If server validation rejects an item while other accepted items pass, the result identifies each rejected item and its reason; valid items are still applied and verified as a partial batch. All valid accepted items are written together in a single routine PUT; a partial batch means some accepted items were excluded by server validation before that one PUT, not that some items were written and others failed mid-write. The app reads the result back for verification and offers undo; undo is verified. **Undo limitation: undo only works if the routine is unchanged since apply — any later edit to the routine in Hevy blocks undo.** An unconfirmed write outcome blocks retry until you refresh the review. A stale preview is rejected for a fresh review.

The current write guard permits one-rep changes and positive weight increases capped at the smaller of 2.5 kg or 5%, on normal working sets. No write occurs without explicit approval.

## How to try it

1. Open the live app. The default experience is the labelled synthetic DEMO; use it to explore Overview, Review, Next Block, and Settings. Demo approvals and writes are simulated only.
2. For the real account path, choose the Hevy connection option and authorize your own account. The connected app opens a real-data 28-day Review.
3. In Review, inspect the selected routine, match states, coverage, metric rules, and any abstentions. Estimated and Ambiguous matches do not contribute to metrics.
4. In Next Block, inspect each available proposal and its diff. Accept or reject items individually. Approving the batch writes only accepted valid items, then reads back the routine for verification. Review per-item apply results; server validation can make a batch partial. **Undo limitation: undo is available only for a verified apply and only if the routine is unchanged since apply — any later edit in Hevy blocks undo.** If the write outcome is unconfirmed, refresh Review before taking further action.

## Independence and data disclosure

Adaptive Session is an independent third-party tool, not an official Hevy product and not affiliated with or endorsed by Hevy. It uses no Hevy logo or assets. The DEMO contains synthetic data and simulated interactions. Real account data appears only after OAuth connection.

## Technical notes

- Zero-dependency Node.js backend and HTML application.
- OAuth client secret and tokens remain server-side; tokens are encrypted at rest with AES-256-GCM.
- Review reads workouts and routines through the server and reports page/item coverage, including truncation.
- The batch write path checks the routine baseline, validates changes server-side, serializes writes per routine, reads back after writes, and verifies undo.
- Disconnect deletes account-linked tokens, sessions, and apply/undo snapshots; it does not reverse routine changes already written to Hevy.
- Automated suites include OAuth/backend, diagnosis, review, batch, seed, and setup coverage. See the repository README for the current file layout and commands.

## Privacy and support links

- Privacy policy: https://kamfaichoi.github.io/adaptive-session/privacy.html
- Support page: https://kamfaichoi.github.io/adaptive-session/support.html
- Public repository: https://github.com/kamfaichoi/adaptive-session
- Support email: caijinhui.code@gmail.com

## Known limitations

- The pre-review OAuth account limit and available judge slots depend on the Hevy developer app configuration.
- Review collection is capped at 200 workouts and 50 routines; coverage indicates when results are truncated.
- The real Review currently uses Confirmed matches for metrics and marks Estimated/Ambiguous matches as needing confirmation.
- Recorded progress currently abstains because mixed exercise records are not safely comparable.
- Apply is restricted to bounded changes in normal working sets.
- **Undo limitation: undo only works if the routine is unchanged since apply — any later edit to the routine in Hevy blocks undo.**

## Synthetic seed disclosure

The developer used their own Hevy account to seed labelled synthetic test data ([TEST-DELETE-ME]): one routine and eight workouts, to verify the review and apply/undo loop. The seeded routine has been deleted. The eight labelled synthetic workouts remain because the Hevy API and web app do not provide workout deletion. They are not real training history. Seed endpoints are disabled in production.
