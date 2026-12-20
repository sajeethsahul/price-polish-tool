# Price Polish — handoff state (update when it changes)

## Rules for any AI agent
- Read this file and docs/sdd/changes/* before doing anything.
- Report only what you saw in tool output. Line numbers only from `git grep -n`, never memory.
- Do not change price-writing code (revert.server.ts, history-supersession.server.ts,
  worker.server.ts, api.push-storefront.ts, api.bulk-price.ts) without an approved spec
  and a failing test first.
- No commits, pushes or merges unless the human says so. One commit per phase.
- Invariant: an older operation must never silently overwrite a newer price decision.

## Branch
fix/ownership-gates on main 890f6f4. Nothing pushed.
857df7c baseline (Tasks 1-3 + processExpiredWindow extraction); 49b243d revert test hook;
c3cd1d3 tests S9-S15.
Stage 5a (per-row live-price + ownership re-check, revert.server.ts): [UNCOMMITTED | COMMITTED <hash>]
Backup: revert-5a.patch (untracked).

## Verified by human-run output
tsc clean; eslint 0 errors on revert.server.ts; suite S1-S8, S10-S15 pass;
S9 has 3 known failing findings.

## Open work, in order
1. Commit 5a. 2. S16-S18 (tests only). 3. Change 001 (retry-failed). 4. Final tsc/lint/suite.

## Pending human decisions
publish-path overwrite policy; expiry restores baseline vs previous state;
undo-price messaging; locale keys; lint-cleanup review (useSafeAppBridge, tabIndex).