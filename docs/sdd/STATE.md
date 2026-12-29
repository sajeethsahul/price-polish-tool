# Price Polish — handoff state (update when it changes)

## Rules for any AI agent
- Read this file and docs/sdd/specs/price-write-paths.md before doing anything.
- Report only what you saw in tool output. Line numbers only from `git grep -n`, never memory.
- Do not change price-writing code (revert.server.ts, history-supersession.server.ts,
  worker.server.ts, api.push-storefront.ts, api.bulk-price.ts) without an approved spec
  and a failing test first. Scenario S9b enforces the price-write allowlist.
- No commits, pushes or merges unless the human says so. One commit per phase.
- Invariant: an older operation must never silently overwrite a newer price decision.

## Branch: fix/ownership-gates (local only, nothing pushed), based on main 890f6f4
857df7c  Tasks 1-3 baseline + processExpiredWindow extraction (pure move)
49b243d  setRevertBeforeWriteHook (test hook, no-op by default)
c3cd1d3  tests S9-S15, pre-fix evidence
2161aaa  Stage 5a: per-row pre-write re-check (live price + ownership), revert.server.ts
6f4a99d  tests updated for 5a
b04c210  Change 001 proposal approved
f31428e  Change 001: api.retry-failed route retired; S9 replaced by S9b allowlist guard
17af962  price-write-paths spec
b90b1aa  Change 001 archived
51acd72  tests S16-S18
<hash>   RevertBeforeWriteHook docstring fix (comment only)

## Verified by human-run output
- yarn run typecheck clean.
- Suite: 74 PASS, 0 FAIL, 19 scenario blocks, exit 0.
- Mutation checks (red then green):
  - cross-row cache of fresh prices: 6 FAIL (S16-fresh-queries + 5 S17 checks); S14/S15 stay green.
  - ownership re-check disabled: 4 FAIL, all S18; nothing else fails.
- Note: S18 seeds row A an hour old with no completedAt. With no age gap, A.createdAt and
  B.completedAt can tie within one millisecond and the ownership read picked A.

## Open work
1. Final lint run (expect 0 errors; existing no-explicit-any warnings).
2. Decision queue below.

## Pending human decisions
- Should publish paths refuse to overwrite a newer owner without explicit resolution?
- Scheduled expiry: restore baseline or previous applicable state?
- api.undo-price: no top-level superseded count or message for a superseded-only revert.
- Locale keys for the new "Protected" strings; English fallback in t().
- Review of the lint cleanup in the baseline commit (useSafeAppBridge lost its try/catch;
  app.rules.tsx tabIndex).
- history-ownership resolver on an exact timestamp tie (A.createdAt == B.completedAt): not read yet.
- Before any merge: git fetch and check whether main moved; apply the PriceHistory migration
  before deploying; untrack .react-router (separate hygiene commit).
- Business decision: continue / pivot / pause / stop (market research in progress).