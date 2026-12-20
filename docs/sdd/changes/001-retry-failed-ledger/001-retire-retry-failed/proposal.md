# Change 001: retire api.retry-failed.ts
Status: DRAFT, pending repo-wide grep + (optional) production-log check

Problem: the route re-applies StagedPrice rows via legacy productVariantUpdate,
never reads userErrors, returns success:true unconditionally, and writes no
PriceHistory row. Zero callers in app/ (git grep evidence in explore.md).

Scope
1. Delete app/routes/api.retry-failed.ts.
2. Tests: remove S9 and its harness-only pieces (billing seed, authenticate mock,
   productVariantUpdate mock handler) unless another scenario uses them.
3. Add scenario S9b, a static guard: productVariantUpdate / productVariantsBulkUpdate
   appear only in the allowlist below. Failing means a new price-write path
   appeared without a spec.
   Allowlist: api.push-storefront.ts, api.bulk-price.ts, worker.server.ts, revert.server.ts.
4. Update tests/run-revert-regression.cmd header: no expected failures remain.
5. Update docs/sdd/specs/price-write-paths.md with the allowlist and the invariant.

Out of scope: locale keys server.retryFailed / server.invalidFailedItems (leave as
orphans), StagedPrice model changes, publish-path ownership policy, retryFailedOnly.

Acceptance
- tsc clean; eslint 0 errors.
- Suite: S1-S8, S9b, S10-S18 pass, exit code 0.
- Repo-wide grep for "retry-failed" shows no code references.

Risks: an unseen caller (mitigated by greps/logs); losing the S9 evidence
(preserved in commit c3cd1d3).