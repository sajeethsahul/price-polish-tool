-- ============================================================================
-- Task 2 — PriceHistory supersession (ownership tracking)
-- ============================================================================
-- Adds the ownership ledger to PriceHistory:
--   * supersededByHistoryId : id of the newer successful mutation that took
--                             ownership of this shop+variant away from the row
--   * completedAt           : when the Shopify mutation actually succeeded
--                             (supersession is ordered by this, NOT createdAt)
--   * indexes for ownership lookups and revert-sibling scans
--
-- SAFETY / REVERSIBILITY
--   * Additive only. No column is dropped, renamed, retyped or re-defaulted.
--   * Every column is NULLABLE, so existing rows and old application code keep
--     working unchanged during an incremental rollout.
--   * Every statement is idempotent (IF NOT EXISTS), so re-running is a no-op.
--   * No data is rewritten. Existing rows keep supersededByHistoryId = NULL and
--     completedAt = NULL; application logic treats those as "ambiguous, resolve
--     at read time" rather than "definitely still effective".
--
-- APPLY WITH:  tests\run-task2-migration.cmd   (prompts, then runs db-only DDL)
-- Do NOT apply to a shared/production database without explicit sign-off.
-- ============================================================================

ALTER TABLE "PriceHistory"
  ADD COLUMN IF NOT EXISTS "supersededByHistoryId" TEXT;

ALTER TABLE "PriceHistory"
  ADD COLUMN IF NOT EXISTS "completedAt" TIMESTAMP(3);

-- Ownership lookup: "which rows for this shop+variant are candidates?"
CREATE INDEX IF NOT EXISTS "PriceHistory_shop_variantId_idx"
  ON "PriceHistory"("shop", "variantId");

-- Ownership ordering: completion-time scans over one shop+variant.
CREATE INDEX IF NOT EXISTS "PriceHistory_shop_variantId_completedAt_idx"
  ON "PriceHistory"("shop", "variantId", "completedAt");

-- Chain traversal: "what superseded this row?" / reverse lookups.
CREATE INDEX IF NOT EXISTS "PriceHistory_supersededByHistoryId_idx"
  ON "PriceHistory"("supersededByHistoryId");

-- ----------------------------------------------------------------------------
-- OPTIONAL reconciliation (NOT run automatically, NOT part of the migration).
-- ----------------------------------------------------------------------------
-- We deliberately do NOT backfill supersession. A retroactive backfill would
-- silently mark historical rows as superseded and invalidate reverts that
-- merchants can legitimately still perform today. Instead the revert flow
-- resolves ownership at read time (see app/utils/history-ownership.ts), which
-- gives the same protection for old rows without rewriting history.
--
-- If, after review, you want the ledger materialised for old rows, run the
-- following ONLY for campaigns whose older same-variant rows are known to have
-- been replaced by a newer successful mutation:
--
-- WITH ranked AS (
--   SELECT
--     "id",
--     LEAD("id") OVER (
--       PARTITION BY "shop", "variantId"
--       ORDER BY COALESCE("completedAt", "createdAt") ASC, "id" ASC
--     ) AS "nextId"
--   FROM "PriceHistory"
-- )
-- UPDATE "PriceHistory" ph
-- SET "supersededByHistoryId" = ranked."nextId"
-- FROM ranked
-- WHERE ph."id" = ranked."id"
--   AND ranked."nextId" IS NOT NULL
--   AND ph."supersededByHistoryId" IS NULL;
