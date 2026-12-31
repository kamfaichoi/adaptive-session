# Adaptive Session — Hevy Labs intake copy

## App name
Adaptive Session

## Category
Best Insight

## Live app
https://20.2.82.193.sslip.io/app

## One-line pitch
See where your last 28 days of training differ from your current Hevy routine, which sets counted, and whether the evidence supports a change.

## Short description
Adaptive Session compares your current Hevy routine with recorded workouts. It shows which sessions match, where planned sets were missed, and when the evidence is too uncertain to recommend a change. Review each proposed adjustment before approving it. Accounts without a usable routine receive a read-only exercise review.

## The one decision this entry is built around

Everything below serves one complete, reproducible example (labelled synthetic DEMO data, reproducible in the app's 2-minute walkthrough):

**Question.** Barbell Bench Press is prescribed as 4 sets × 6–8 reps at 80 kg in the selected routine. Should its target weight change for the next block?

**Inputs, all visible in the walkthrough.**
- Match Share for this DEMO snapshot: **14 of 16** planned sessions recorded in the 28-day window (87.5%). In the DEMO this share is recorded selected-routine sessions divided by planned sessions; on a connected account the same-named metric instead uses valid-date workouts in the window as its denominator. Either way it is a composition count. It is not calendar adherence, effort, or a reason to change anything by itself; a lifter alternating several routines would legitimately score lower on each one.
- Bench Press itself: **4 Confirmed exposures**, **16 of 16 planned work sets recorded**. Set completion credits each exercise only up to its planned set count, so extra sets on one exercise cannot hide a missed set on another.
- The deciding evidence: the latest two Bench Press sessions were **4/4 sets at 8 reps — the top of the prescribed 6–8 range — at 80 kg**.

**Reasoning.** The proposal rule fires only when a stalled-or-topped-out pattern is actually observed: here, the lifter repeatedly completed the top of the prescribed rep range at the same weight, so the smallest standard increment is the next testable step. Standing Calf Raise, in the same snapshot, has **zero matched exposures**, so it is held — no evidence, no proposal.

**Decision.** One bounded proposal: **Bench Press 80 → 82.5 kg**, sets and reps unchanged (4 × 6–8). The user accepts or rejects it; nothing is auto-applied. In the DEMO the write is simulated; on a connected account an accepted item is written once, read back, and can be undone only while the routine is unchanged since the apply.

**Sensitivity (within this DEMO comparison).** Confirmed-only evidence (4 Bench exposures) supports the proposal. Including Estimated matches adds Seated Cable Row (3 exposures) without changing the Bench decision. Including Ambiguous/Unmatched records still holds Calf Raise. The decision is unchanged under all three inclusion rules.

**Not the production rule.** This synthetic DEMO illustrates a rep-range decision. With only four Confirmed Bench sessions, the connected-account plateau rule below would return insufficient evidence and make no proposal.

**What would reverse it.** If the latest sessions had not reached the top of the rep range, or the exposures were missing, estimated-only, or truncated, the same rule produces no proposal — the app says so instead of guessing.

## How the real-account diagnosis rule works (no black box)

On a connected account, Next Block proposals come from an explicit, deterministic plateau rule — not from a language model:

- **Trigger.** For one exercise, using its best normal set per session (Epley estimate): at least **6 sessions spanning at least 21 days**, best-set estimate slope **≤ +0.5% per week**, and the **mean of the latest 3 sessions within +1.5% of the mean of the prior 3**, and **non-best-set completion not declining** (mean non-best-set reps of the latest 3 sessions within −10% of the prior 3; a larger decline classifies the exercise *plateau-completion-declining* and yields no proposal). Only Confirmed workout matches feed this rule, and a proposal is produced only when the review state is ready (a selected routine, no unresolved Estimated/Ambiguous matches, no truncated coverage, at least 2 Confirmed workouts in the window).
- **Why this change.** A flat best-set trend across six or more sessions is the observed stall the rule responds to. It proposes exactly one small variable: **+1 rep** on the exercise's normal sets when all sets share the same rep target below 20; otherwise a **weight step capped at the smaller of 2.5 kg and 5%** of the current weight. One variable, so the next block's result is easier to interpret — changing a single variable simplifies interpretation without establishing causation.
- **What reverses it.** A slope above +0.5% per week is classified *progressing* and yields **no proposal** — a positive slope supports maintaining the current prescription, so it is left alone. A non-best-set completion decline beyond −10% yields *plateau-completion-declining*: maintain, no write. Fewer than 6 sessions, a shorter span, unresolved matches, or truncated coverage yield *insufficient evidence*: maintain, no write. The rule is a heuristic signal, not a coaching or medical judgement, and it cannot see effort/RPE, technique, readiness, or recovery.

## Long description

Adaptive Session is an independent third-party companion for reviewing recorded training against the currently selected routine and considering bounded next-block changes. It is not affiliated with or endorsed by Hevy and does not use Hevy logos or branding assets.

**Historical-version caveat.** Review compares recorded workouts against the routine **as it exists today**. Hevy does not expose past versions of a routine, so if you edited a routine after a workout, that workout is compared against the current version, not the version in force when you trained. The write-time baseline check protects the apply step; it does not retroactively fix this comparison caveat, and the app states it rather than hiding it.

The app has two clearly separated tracks:

1. **DEMO — synthetic data.** The demo uses fabricated, locally held examples. Its approvals, batch write-back, read-back checks, and undo are simulated in browser memory; it does not access or change a Hevy account. Synthetic and simulated labels remain visible in the demo.
2. **Real — OAuth-connected Hevy data.** After you connect through Hevy OAuth, the server reads workouts and routines and presents the real account track. OAuth credentials and tokens stay server-side. The app does not present synthetic demo data as a real account result.

### A. Review: current routine versus actual

Review covers a 28-day window for a selected routine. It lists workout matching states—**Confirmed**, **Estimated**, **Ambiguous**, and **Unmatched**—with the basis for each match. Matching-summary counts cover all workout records read; Selected Routine Match Share uses only valid-date workouts in the review window as its denominator, and only Confirmed matches count in its numerator. Metrics are computed from Confirmed matches only; Estimated and Ambiguous matches require confirmation before they can contribute.

Review shows Selected Routine Match Share, set completion, comparable volume trend, and recorded progress with each metric's rule and limitations. Set completion counts recorded normal sets only for exercise-template IDs in the routine and caps each exercise at its planned set count. Recorded progress currently abstains because mixed exercise records are not safely comparable. Other values can also be unavailable when there is not enough evidence.

**Next-session evidence (read-only, no-routine accounts).** When a connected account has no usable routine, the app does not infer one and cannot write. Instead it shows a read-only evidence card: per exercise, comparable sessions are workouts with at least one normal weighted set for the same exercise template (bodyweight and unweighted sets are excluded), with each session's date, best set, and Epley estimate shown. A call needs at least 3 comparable sessions and a latest session within 56 days; otherwise it abstains as insufficient evidence. A small increase is supported only when sessions span at least 14 days, the latest estimate is at least 5% above the mean of the previous comparable sessions, the latest estimate is not below the immediately previous comparable session, top-set reps are not lower than the prior median, and workout coverage is not truncated; the suggested step is capped at the smaller of 2.5 kg and 5% of the latest top weight. Otherwise the card says hold, which means only that this rule did not support an increase, not a safety judgement. A hold caused by truncated coverage is labelled as an evidence problem, not a performance result. No effort/RPE, technique, readiness, or recovery data are available, so the card cannot establish that an increase is safe or will succeed.

### B. Next Block: review and apply proposals

When the plateau rule above triggers, Next Block shows a per-item diff with its supporting evidence (sessions, span, slope, recent-versus-prior change). You can accept or reject each proposal. Only accepted proposals are included in the batch. The server re-reads the selected routine, checks the preview baseline, validates each allowed change, and writes the valid accepted changes. If server validation rejects an item while other accepted items pass, the result identifies each rejected item and its reason; valid items are still applied and verified as a partial batch. All valid accepted items are written together in a single routine PUT; a partial batch means some accepted items were excluded by server validation before that one PUT, not that some items were written and others failed mid-write. The app reads the result back for verification. **Undo limitation: undo is available only for a verified apply and only if the routine is unchanged since apply — any later edit to the routine in Hevy blocks undo, and disconnecting deletes the snapshots undo depends on.** An unconfirmed write outcome blocks retry until you refresh the review. A stale preview is rejected for a fresh review.

The current write guard permits one-rep changes and positive weight increases capped at the smaller of 2.5 kg or 5%, on normal working sets. No write occurs without explicit approval.

### How this differs from the Hevy MCP tools

Two public Hevy MCP projects (gCuadros/hevy-mcp and chrisdoc/hevy-mcp, as checked 2026-12-18) already offer training analytics and routine modification through an external AI client, with client-mediated confirmations. Adaptive Session does not claim analytics, updates, approval, or OAuth are individually unique. Its distinction is the integrated, inspectable decision process in a dedicated browser app: explicit match states and exclusions, a stated deterministic diagnosis rule, bounded per-item diffs, read-back verification, and guarded undo — usable without configuring an external AI client.

## How to try it

1. Open the live app. The default experience is the labelled synthetic DEMO; start the 2-minute walkthrough to see the worked decision above end to end, then explore Overview, Review, Next Block, and Settings. Demo approvals and writes are simulated only.
2. For the real account path, choose the Hevy connection option and authorize your own account. The connected app opens a real-data 28-day Review.
3. In Review, inspect the selected routine, match states, coverage, metric rules, and any abstentions. Estimated and Ambiguous matches do not contribute to metrics. If your account has no usable routine, you get the read-only next-session evidence card instead — no routine is inferred and nothing can be written.
4. In Next Block, inspect each available proposal and its diff. Accept or reject items individually. Approving the batch writes only accepted valid items, then reads back the routine for verification. Review per-item apply results; server validation can make a batch partial. **Undo limitation: undo is available only for a verified apply and only if the routine is unchanged since apply — any later edit in Hevy blocks undo.** If the write outcome is unconfirmed, refresh Review before taking further action.

## Independence and data disclosure

Adaptive Session is an independent third-party tool, not an official Hevy product and not affiliated with or endorsed by Hevy. It uses no Hevy logo or assets. The DEMO contains synthetic data and simulated interactions. Real account data appears only after OAuth connection.

## Technical notes

- Zero-dependency Node.js backend and HTML application.
- OAuth client secret and tokens remain server-side; tokens are encrypted at rest with AES-256-GCM.
- Review reads workouts and routines through the server and reports page/item coverage, including truncation.
- The batch write path checks the routine baseline, validates changes server-side, serializes writes per routine, reads back after writes, and verifies undo.
- Disconnect deletes account-linked tokens, sessions, and apply/undo snapshots (which also removes the ability to undo those applies); it does not reverse routine changes already written to Hevy.
- Automated suites include OAuth/backend, diagnosis, review, batch, seed, and setup coverage. See the repository README for the current file layout and commands.

## Privacy and support links

- Privacy policy: https://kamfaichoi.github.io/adaptive-session/privacy.html
- Support page: https://kamfaichoi.github.io/adaptive-session/support.html
- Public repository: https://github.com/kamfaichoi/adaptive-session
- Support email: caijinhui.code@gmail.com

## Known limitations

- The pre-review OAuth account limit and available judge slots depend on the Hevy developer app configuration.
- Review collection is capped at 200 workouts and 50 routines; coverage indicates when results are truncated.
- Review compares workouts against the currently selected routine version; past routine versions are not available from Hevy.
- The real Review currently uses Confirmed matches for metrics and marks Estimated/Ambiguous matches as needing confirmation.
- Recorded progress currently abstains because mixed exercise records are not safely comparable.
- Apply is restricted to bounded changes in normal working sets.
- **Undo limitation: undo only works if the routine is unchanged since apply — any later edit to the routine in Hevy blocks undo.**

## Synthetic seed disclosure

The developer used their own Hevy account to seed labelled synthetic test data ([TEST-DELETE-ME]): one routine and eight workouts, to verify the review and apply/undo loop through the real API. The seeded routine has been deleted; the eight labelled synthetic workouts remain in that account. They are synthetic API test records, not real training history. Seed endpoints are disabled in production.
