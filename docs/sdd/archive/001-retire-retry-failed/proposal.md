Status: DONE (f31428e)
# Change 001: retire api.retry-failed.ts
Status: APPROVED (repo-wide grep done: no callers in app/; 60-day production-log check: [DONE/SKIPPED])

Problem: the route re-applies StagedPrice rows via legacy productVariantUpdate, never
reads userErrors, returns success:true unconditionally, and writes no PriceHistory row.
No callers in app/ (git grep evidence in explore.md). Commit c3cd1d3 preserves S9.

Scope
1. Delete app/routes/api.retry-failed.ts.
2. tests/revert-regression.test.mjs: remove S9, the route bundling, the billing seed,
   the authenticate mock and the productVariantUpdate mock branch ONLY where nothing
   else uses them (git grep proof first). Do NOT touch Scenario 8 (retryFailedOnly revert).
3. Add S9b: scan app/**/*.ts(x), skipping app/locales. Fail if productVariantUpdate,
   productVariantsBulkUpdate, productUpdate, productSet or bulkOperationRunMutation
   appears outside: api.push-storefront.ts, api.bulk-price.ts, worker.server.ts,
   revert.server.ts. Print file:line of each offender.
4. Regenerate .react-router with `yarn run typecheck`; remove stale
   +types/api.retry-failed.ts if typegen leaves it. Do not untrack .react-router.
5. Update tests/run-revert-regression.cmd and the suite header: no expected failures.
6. CREATE docs/sdd/specs/price-write-paths.md (allowlist, invariant, publish vs restore).

Out of scope: locale keys server.retryFailed / server.invalidFailedItems, StagedPrice,
retryFailedOnly, publish-path ownership policy.

Acceptance
- yarn run typecheck clean; eslint 0 errors on touched files.
- Suite: S1-S8, S9b, S10-S15 pass, exit code 0.
- git grep -n -i "retry-failed" -- . (excluding app/locales, tests/.generated) shows
  only history or docs references, no code.