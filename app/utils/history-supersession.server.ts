/**
 * Atomic PriceHistory supersession writer (Task 2).
 *
 * Every successful app-driven Shopify price mutation must go through
 * `recordSuccessfulPriceChange`. It writes the new PriceHistory row AND marks
 * the row it replaced — atomically, in one transaction, under a lock that is
 * held for the whole read-modify-write.
 *
 * ── Locking mechanism ───────────────────────────────────────────────────────
 * Two locks, both scoped to the transaction:
 *
 *   1. `pg_advisory_xact_lock(hashtext('<shop>:<variantId>'))`
 *      A Postgres transaction-scoped advisory lock keyed by shop+variant.
 *      This is the SERIALISATION primitive: two concurrent publishes for the
 *      same variant cannot interleave "find prior row → mark superseded →
 *      insert new row". The second transaction blocks at the lock until the
 *      first commits, so it always observes the first row and can chain onto
 *      it. It is released automatically on commit/rollback — no leak on crash.
 *      The key is hashed on the CANONICAL variant id so the numeric and gid
 *      spellings of a variant map to the same lock.
 *
 *   2. `SELECT ... FOR UPDATE` on the current owner row(s) inside that
 *      transaction. Row-level locking makes the "who owns this variant" read
 *      part of the same critical section and protects against any writer that
 *      bypasses the advisory lock (e.g. legacy code paths, manual SQL).
 *
 * Why not FOR UPDATE alone: a row lock can only lock rows that already exist,
 * so it cannot serialise two first-time writers for a variant with no rows.
 * The advisory lock closes that gap.
 *
 * Note: rows are inserted before the prior rows are locked, which is safe
 * because the advisory lock already guarantees only one writer per variant is
 * inside this critical section.
 */

import { Prisma } from "@prisma/client";
import prisma from "../db.server";
import {
  canonicalVariantId,
  collectVariantIdForms,
  compareOwnershipOrder,
  type HistoryOwnershipRow,
} from "./history-ownership";

export type RecordPriceChangeInput = {
  shop: string;
  variantId: string;
  batchId: string;
  oldPrice: number;
  newPrice: number;
  campaignId?: string | null;
  productId?: string | null;
  oldCompareAtPrice?: number | null;
  isManual?: boolean;
  /**
   * The instant the Shopify mutation actually succeeded. Supersession is
   * ordered by this value, not by row-creation or job-creation time.
   */
  completedAt?: Date | null;
};

export type RecordPriceChangeResult = {
  historyId: string;
  /** Rows this mutation took ownership away from. */
  supersededHistoryIds: string[];
  /** Set when an already-completed newer mutation still owns the variant. */
  supersededBy: string | null;
};

const TRANSACTION_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

type PriorHistoryRow = {
  id: string;
  variantId: string;
  createdAt: Date;
  completedAt: Date | null;
  supersededByHistoryId: string | null;
};

function toOwnershipRow(row: PriorHistoryRow): HistoryOwnershipRow {
  return {
    id: row.id,
    variantId: row.variantId,
    createdAt: row.createdAt,
    completedAt: row.completedAt,
    supersededByHistoryId: row.supersededByHistoryId,
  };
}

export async function recordSuccessfulPriceChange(
  input: RecordPriceChangeInput
): Promise<RecordPriceChangeResult> {
  const variantId = String(input.variantId ?? "").trim();
  if (!variantId) {
    throw new Error("recordSuccessfulPriceChange: variantId is required");
  }

  const completedAt = input.completedAt ?? new Date();
  const variantIdVariants = collectVariantIdForms([variantId]);
  const lockKey = `pricehistory:${input.shop}:${canonicalVariantId(variantId)}`;

  return prisma.$transaction(async (tx) => {
    // 1. Serialise every writer for this shop+variant until we commit.
    //    pg_advisory_xact_lock() returns void, which Prisma's $queryRaw cannot
    //    deserialize — $executeRaw discards the (empty) result set instead.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${lockKey}))`;

    // 2. Record this mutation.
    const created = await tx.priceHistory.create({
      data: {
        shop: input.shop,
        campaignId: input.campaignId ?? null,
        productId: input.productId ?? null,
        variantId,
        oldPrice: input.oldPrice,
        oldCompareAtPrice: input.oldCompareAtPrice ?? null,
        newPrice: input.newPrice,
        isManual: input.isManual === true,
        batchId: input.batchId,
        completedAt,
      },
    });

    // 3. Rows that currently claim ownership of this variant.
    const priorRows = await tx.$queryRaw<PriorHistoryRow[]>`
      SELECT "id", "variantId", "createdAt", "completedAt", "supersededByHistoryId"
      FROM "PriceHistory"
      WHERE "shop" = ${input.shop}
        AND "variantId" IN (${Prisma.join(variantIdVariants)})
        AND "id" <> ${created.id}
        AND "supersededByHistoryId" IS NULL
      ORDER BY COALESCE("completedAt", "createdAt") DESC, "id" DESC
      FOR UPDATE
    `;

    if (priorRows.length === 0) {
      return { historyId: created.id, supersededHistoryIds: [], supersededBy: null };
    }

    const newRow: HistoryOwnershipRow = {
      id: created.id,
      variantId: created.variantId,
      createdAt: created.createdAt,
      completedAt,
      supersededByHistoryId: null,
    };

    const priors = priorRows.map(toOwnershipRow);
    const olderPriors = priors.filter((row) => compareOwnershipOrder(row, newRow) <= 0);
    const newerPriors = priors.filter((row) => compareOwnershipOrder(row, newRow) > 0);

    // Rows that completed before this mutation were replaced by it.
    // revertStatus is stamped at WRITE time, not only when a revert is later
    // blocked: a superseded row must never look "pending" (retryable) to any
    // consumer keyed off revertStatus — the gap scenario 8 exposed.
    if (olderPriors.length > 0) {
      await tx.priceHistory.updateMany({
        where: { id: { in: olderPriors.map((row) => row.id) } },
        data: { supersededByHistoryId: created.id, revertStatus: "superseded" },
      });
    }

    // A row that completed AFTER this mutation keeps ownership: completion
    // order decides, even when this transaction reached the database first.
    if (newerPriors.length > 0) {
      const owner = newerPriors.reduce(
        (best, row) => (compareOwnershipOrder(row, best) > 0 ? row : best),
        newerPriors[0]
      );
      const stragglers = newerPriors
        .filter((row) => row.id !== owner.id)
        .map((row) => row.id);

      await tx.priceHistory.update({
        where: { id: created.id },
        data: { supersededByHistoryId: owner.id, revertStatus: "superseded" },
      });
      if (stragglers.length > 0) {
        await tx.priceHistory.updateMany({
          where: { id: { in: stragglers } },
          data: { supersededByHistoryId: owner.id, revertStatus: "superseded" },
        });
      }

      return {
        historyId: created.id,
        supersededHistoryIds: olderPriors.map((row) => row.id),
        supersededBy: owner.id,
      };
    }

    return {
      historyId: created.id,
      supersededHistoryIds: priors.map((row) => row.id),
      supersededBy: null,
    };
  }, TRANSACTION_OPTIONS);
}
