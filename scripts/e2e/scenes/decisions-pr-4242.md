---
pr: 4242
repo: example-org/termag
branch: e2e/stub-review-dialog
thread: e2e-thread-none
---
# Decision log

Synthetic decisions for the e2e stack's stub PR example-org/termag#4242
(scripts/e2e/decisions.test.sh). No real PR or person is behind them.

## D-001 Keep the review dialog's draft in session storage
- status: open
- decided-by: agent (claude-opus-5-5)
- reversible: yes
- affects: frontend/src/pages/chat/ReviewDialog.tsx
- logged: 2026-12-10T09:12:00Z

**Context.**
A half-written review is lost when the tab reloads. Local storage outlives the PR; session storage
does not.

**Options.**
1. Session storage, keyed by repository and PR number.
2. Local storage with a 7-day expiry.
3. A server-side draft table.

**Choice.**
Session storage: it needs no migration and forgets drafts with the tab.

**If overridden.**
Move the key to local storage and add an expiry sweep on load.

## D-002 Refuse a review on a draft PR
- status: escalated
- decided-by: agent (claude-opus-5-5)
- reversible: costly
- affects: backend/src/routes/prs.ts
- logged: 2026-12-10T09:40:00Z

**Context.**
GitHub accepts an approval on a draft, but the author has not asked for one yet.

**Options.**
1. Refuse with 409 and say why.
2. Allow it and show a warning.

**Choice.**
Refuse with 409 `pr_is_draft`; the product question is escalated to a reviewer.

**If overridden.**
Drop the check and show a warning banner above the dialog instead.

## D-003 Sort the queue by last activity
- status: open
- decided-by: agent
- reversible: yes
- affects: frontend/src/pages/chat/ReviewsPage.tsx
- logged: 2026-12-10T10:05:00Z

**Context.**
The queue was in GitHub search order, which shifts between loads.

**Options.**
1. Last activity, newest first.
2. Age of the review request, oldest first.

**Choice.**
Last activity, newest first, with the request age as a tiebreaker.

**If overridden.**
Swap the comparator; the tiebreaker stays.

## D-004 One stub token for every e2e scene
- status: approved
- decided-by: agent
- reversible: yes
- affects: scripts/e2e/scenes/
- logged: 2026-12-09T16:20:00Z

**Context.**
Each scene stored its own fake GitHub token.

**Options.**
1. Share one constant.
2. Keep one per scene.

**Choice.**
One per scene, so a scene's failures name it.

**If overridden.**
Move the token into lib.sh.

## D-005 Retry the CI status read once
- status: superseded
- decided-by: agent
- reversible: yes
- affects: backend/src/services/prPipeline.ts
- logged: 2026-12-09T14:02:00Z
- superseded-by: D-003

**Context.**
The stub's check-runs read was flaky under load.

**Options.**
1. Retry once after 500 ms.
2. Fix the stub.

**Choice.**
Retry once.

**If overridden.**
Remove the retry.
