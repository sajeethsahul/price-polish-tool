# Change 001 outcome: retire api.retry-failed.ts
Done in f31428e (spec: 17af962). Branch fix/ownership-gates, not pushed.
Verified by human-run output: yarn run typecheck clean; suite 55 PASS, 0 FAIL, 16 scenario blocks,
exit 0 (S9 removed, S9b added). Generated types: only retry-failed lines changed.
Production-log check for POST /api/retry-failed: [DONE / SKIPPED, whichever is true]
Deviation from proposal: none. S9 evidence preserved in c3cd1d3.