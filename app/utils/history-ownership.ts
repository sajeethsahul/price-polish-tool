/**
 * PriceHistory ownership primitives (Task 2).
 *
 * PriceHistory is an event log, not an ownership ledger. This module contains
 * the pure, dependency-free rules that decide which row currently OWNS a
 * shop+variant price:
 *
 *   - a row is the effective owner when nothing superseded it
 *   - supersession is ordered by COMPLETION time (when the Shopify mutation
 *     actually succeeded), never by row-creation time or job-creation time
 *   - legacy rows (written before `supersededByHistoryId` existed) are NULL on
 *     that column, so NULL is never treated as proof of ownership: a row with a
 *     newer completed sibling is protected too.
 *
 * No Prisma import here on purpose — these rules are pure and unit-testable.
 */

export type HistoryOwnershipRow = {
  id: string;
  variantId: string;
  createdAt: Date;
  completedAt?: Date | null;
  supersededByHistoryId?: string | null;
};

export type HistoryProtectionKind = "superseded_link" | "newer_sibling";

export type HistoryProtection =
  | { protected: false }
  | {
      protected: true;
      kind: HistoryProtectionKind;
      /** The row that took ownership away from this one. */
      supersededByHistoryId: string;
      /** Human-readable flag persisted to revertFailureReason. */
      reason: string;
    };

/** Fallback completion time for rows that carry no usable timestamp. */
const EPOCH_MS = 0;

/**
 * When a row's Shopify mutation actually succeeded.
 *
 * `completedAt` is stamped by the publish paths at the moment Shopify
 * confirmed the mutation. Legacy rows have no `completedAt`, so row creation
 * time is the best available completion proxy — PriceHistory rows are only
 * ever written after Shopify confirms success.
 */
export function completionTimeOf(row: HistoryOwnershipRow): number {
  const completed = row.completedAt ? new Date(row.completedAt).getTime() : Number.NaN;
  if (Number.isFinite(completed)) return completed;

  const created = row.createdAt ? new Date(row.createdAt).getTime() : Number.NaN;
  return Number.isFinite(created) ? created : EPOCH_MS;
}

/**
 * Total order over rows of one variant. Returns > 0 when `a` is newer.
 *
 * Ties on completion time are broken by id descending. `cuid()` ids are
 * lexicographically increasing (timestamp + counter prefix), so this stays
 * deterministic for rows written inside the same millisecond.
 */
export function compareOwnershipOrder(
  a: HistoryOwnershipRow,
  b: HistoryOwnershipRow
): number {
  const timeDelta = completionTimeOf(a) - completionTimeOf(b);
  if (timeDelta !== 0) return timeDelta;
  if (a.id === b.id) return 0;
  return a.id > b.id ? 1 : -1;
}

/**
 * The single effective owner per variant: the row that completed last.
 * Rows already pointed at by another row's `supersededByHistoryId` lose even
 * when their completion time is later — chain integrity wins over timestamps.
 */
export function resolveEffectiveOwnerByVariant(
  rows: HistoryOwnershipRow[]
): Map<string, HistoryOwnershipRow> {
  // A row that CARRIES a supersession link is itself superseded (the link
  // points at the newer row that took ownership). The previous version
  // inverted this — it collected link TARGETS and excluded the owners —
  // which made the true owner lose and created protection cycles. Caught by
  // scenario 4b (concurrent + out-of-order completion).
  const supersededIds = new Set(
    rows
      .filter((row) => typeof row.supersededByHistoryId === "string" && row.supersededByHistoryId.length > 0)
      .map((row) => row.id)
  );

  const owners = new Map<string, HistoryOwnershipRow>();
  for (const row of rows) {
    if (supersededIds.has(row.id)) continue;
    const current = owners.get(row.variantId);
    if (!current || compareOwnershipOrder(row, current) > 0) {
      owners.set(row.variantId, row);
    }
  }
  return owners;
}

/**
 * Decides whether a history row may still be reverted, or whether a newer
 * successful mutation took ownership of the variant's price away from it.
 */
export function resolveHistoryProtection(
  row: HistoryOwnershipRow,
  effectiveOwner: HistoryOwnershipRow | undefined
): HistoryProtection {
  const linkedSuperseder = row.supersededByHistoryId;
  if (typeof linkedSuperseder === "string" && linkedSuperseder.length > 0) {
    return {
      protected: true,
      kind: "superseded_link",
      supersededByHistoryId: linkedSuperseder,
      reason:
        `Superseded by a newer price change for this variant (history: ${linkedSuperseder}). ` +
        "Revert skipped — this campaign no longer owns the variant's current price.",
    };
  }

  if (effectiveOwner && effectiveOwner.id !== row.id) {
    return {
      protected: true,
      kind: "newer_sibling",
      supersededByHistoryId: effectiveOwner.id,
      reason:
        `A newer price change was recorded for this variant (history: ${effectiveOwner.id}). ` +
        "Revert skipped — this campaign no longer owns the variant's current price.",
    };
  }

  return { protected: false };
}

/** Last path segment of a Shopify gid, or the raw id when it is not a gid. */
export function canonicalVariantId(variantId: string): string {
  const trimmed = String(variantId ?? "").trim();
  if (!trimmed) return "";
  const segments = trimmed.split("/").filter((segment) => segment.length > 0);
  return segments.length > 0 ? segments[segments.length - 1] : trimmed;
}

/**
 * Every spelling of a variant id this app may have written to PriceHistory.
 * Different publish paths have historically stored either the bare numeric id
 * or the full gid, so ownership lookups must match both.
 */
export function variantIdForms(variantId: string): string[] {
  const trimmed = String(variantId ?? "").trim();
  if (!trimmed) return [];
  const forms = new Set<string>([trimmed]);
  const canonical = canonicalVariantId(trimmed);
  if (canonical) {
    forms.add(canonical);
    forms.add(`gid://shopify/ProductVariant/${canonical}`);
  }
  return [...forms];
}

/** All spellings for a set of variant ids. */
export function collectVariantIdForms(variantIds: string[]): string[] {
  const forms = new Set<string>();
  for (const variantId of variantIds) {
    for (const form of variantIdForms(variantId)) forms.add(form);
  }
  return [...forms];
}
