# Spec: price-write paths

Status: current as of Change 001 (retire `api.retry-failed.ts`).
Enforced by: scenario S9b in `tests/revert-regression.test.mjs` (static allowlist guard).

## Invariant

**An older operation must never silently overwrite a newer price decision.**

A restore may apply only when the older campaign's change is still the effective change for
that variant, or after a conflict has been explicitly resolved. A campaign is a historical
change set; the current price of a variant belongs to the latest applicable price change
for that variant, not to a campaign status.

## Allowlist

Only these files may contain a Shopify price-write mutation (`productVariantUpdate`,
`productVariantsBulkUpdate`, `productUpdate`, `productSet`, `bulkOperationRunMutation`):

| File | Kind | Role |
| --- | --- | --- |
| `app/routes/api.push-storefront.ts` | publish | Manual publish of staged prices. Writes to Shopify, then records the change in the ledger via `recordSuccessfulPriceChange`, then deletes the staged row. |
| `app/routes/api.bulk-price.ts` | publish | Direct bulk price change. Writes to Shopify, then records each change via `recordSuccessfulPriceChange` (no campaign id). |
| `app/utils/worker.server.ts` | publish + restore | Scheduled publish (records via `recordSuccessfulPriceChange`). Scheduled expiry runs `processExpiredWindow`, which restores through `revertCampaignPrices`. |
| `app/utils/revert.server.ts` | restore | The only restore writer. Ownership gate, drift check and (Stage 5a) a per-row pre-write freshness re-check. |

Callers that write only through `revertCampaignPrices` and contain no mutation of their own:
`api.undo-price.ts`, `api.window-lifecycle-action.ts`.

Not a Shopify writer: `app/utils/history-supersession.server.ts` holds the ledger writer
(`recordSuccessfulPriceChange`, advisory-locked supersession in completion order).

## Publish vs restore

- **Publish paths** establish ownership: the newest successful mutation owns the variant.
  They write to Shopify first, then record the ledger row. They do not pre-check for a newer
  owner. Whether they should is an open policy decision (see below).
- **Restore paths** must respect ownership. `revertCampaignPrices` blocks a row when a newer
  change owns the variant, flags drift when the live price differs from the campaign price,
  and re-checks live price and ownership immediately before each write.

## Restore guarantees (what the tests prove)

- S1, S3, S4b: a revert of an older campaign is blocked when a newer change owns the variant.
- S2: if the live price cannot be fetched, the row is skipped and flagged, never blindly restored.
- S5, S12: a stale snapshot is flagged by drift, not restored.
- S7, S11: partial reverts report restored, protected and failed rows separately.
- S8: protected rows are never selected by `retryFailedOnly`.
- S10, S13: scheduled expiry goes through the same gate, is not reported "restored cleanly"
  when a row was protected, and is idempotent.
- S14, S15: a publish that lands while a revert is in progress (fully recorded, or Shopify
  write landed with the ledger row still pending) is detected by the re-check and not overwritten.

## Known limits (documented, not closed)

- **Residual window:** for each row, the pre-write re-check and the write are two separate
  Shopify operations. Shopify exposes no compare-and-swap for price, so a publish that commits
  inside that single round trip can still be overwritten. A DB lock held across the Shopify
  call was rejected (long-lived row locks, blocked publishes).
- **Cost:** one extra live-price read per restored row, no caching across rows.
- **No endpoint-level tests** for the publish routes; they are covered through
  `recordSuccessfulPriceChange`, not through the routes.

## Open decisions (not part of this change)

- Should publish paths refuse to overwrite a newer owner without explicit resolution?
- Scheduled expiry: restore the baseline, or the previous applicable state?
- `api.undo-price.ts` response carries no top-level superseded count or message for a
  superseded-only revert.
- `requireActiveBilling` treats a pending subscription as inactive, while `api.bulk-price.ts`
  treats it as active.

## Adding a new price-write path

1. Write a spec change first and get it approved.
2. Add the file to the allowlist in S9b **and** to the table above, in the same change.
3. Add tests for its ownership behaviour before the implementation.

## History

- Change 001 retired `api.retry-failed.ts`: unrecorded writes (no ledger row), legacy mutation,
  `userErrors` never read, constant `success: true`, no callers. Evidence: commit `c3cd1d3` (S9).
