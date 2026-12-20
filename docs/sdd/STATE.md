Add f31428e Change 001 and 17af962 price-write-paths spec to the commit list.
Replace the verified-status block: 55 PASS, 0 FAIL, 16 scenario blocks, exit 0, typecheck clean.
Replace the open-work list: 1. S16-S18 (tests only). 2. Final typecheck/lint/suite. 3. Pending decisions.
Delete the line pointing at the old Change 001 proposal path.
# Price Polish — handoff state (update when it changes)

## Rules for any AI agent
- Read this file and docs/sdd/changes/* before doing anything.
- Report only what you saw in tool output. Line numbers only from `git grep -n`, never memory.
- Do not change price-writing code (revert.server.ts, history-supersession.server.ts,
  worker.server.ts, api.push-storefront.ts, api.bulk-price.ts) without an approved spec
  and a failing test first.
- No commits, pushes or merges unless the human says so. One commit per phase.
- Invariant: an older operation must never silently overwrite a newer price decision.

## Branch: fix/ownership-gates (local only, nothing pushed), based on main 890f6f4
857df7c  Tasks 1-3 baseline + processExpiredWindow extraction (pure move)
49b243d  setRevertBeforeWriteHook (test hook, no-op by default)
c3cd1d3  tests S9-S15, pre-fix evidence
2161aaa  Stage 5a: per-row pre-write re-check (live price + ownership), revert.server.ts
6f4a99d  tests updated for 5a (S14/S15 expect pass), syntax-gate support files
a7fef75  SDD notes
b04c210  Change 001 proposal approved

## Verified by human-run output (tree at b04c210's code)
- tsc clean; eslint 0 errors on revert.server.ts (project lint: 0 errors, 203 warnings).
- Suite: 53 PASS, 3 FAIL, 16 scenario blocks, exit 1. The 3 FAILs are the known S9 findings
  (S9-retry-failed-route, S9-unrecorded-write, S9-retry-failed-response). Everything else passes.

## Open work, in order
1. Change 001: retire api.retry-failed.ts. Proposal:
   docs/sdd/changes/001-retry-failed-ledger/001-retire-retry-failed/proposal.md
   Stage A: delete route + regenerate .react-router (yarn run typecheck). Stage B: tests + docs.
   Expected after: 0 FAIL, exit 0 (S9 removed, S9b added).
2. S16-S18 (tests only): multi-row same product, in-flight publish on row 2, ownership re-check in isolation.
3. Final verification: yarn run typecheck, lint, full suite.

## Pending human decisions
publish-path overwrite policy; expiry restores baseline vs previous state; undo-price messaging
for superseded-only reverts; locale keys; review of lint cleanup (useSafeAppBridge try/catch removal,
app.rules.tsx tabIndex); untrack .react-router (separate hygiene commit).