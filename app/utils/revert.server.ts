import prisma from "../db.server";
import { parseShopifyPrice } from "./price-utils";
import {
  canonicalVariantId,
  collectVariantIdForms,
  resolveEffectiveOwnerByVariant,
  resolveHistoryProtection,
  type HistoryOwnershipRow,
} from "./history-ownership";

export type HistoryRecord = {
  id: string;
  variantId: string;
  oldPrice: number;
  newPrice?: number | null;
  productId?: string | null;
  oldCompareAtPrice?: number | null;
  createdAt?: Date;
  completedAt?: Date | null;
  supersededByHistoryId?: string | null;
};

export type RevertResultRow = {
  id: string;
  variantId: string;
  success: boolean;
  error?: string;
  unrecoverableReason?: string;
  /** True when the row was shielded because a newer change owns the variant. */
  superseded?: boolean;
  /**
   * The history row that superseded this one, when known at flag time. Set by
   * the pre-write ownership re-check (Stage 5a) when a newer row appeared while
   * the revert was running.
   */
  supersededByHistoryId?: string;
  /**
   * True when the pre-write freshness re-check (Stage 5a) blocked the restore —
   * either the live price moved between the pre-fetch and the write, or the
   * live price could not be re-verified. Distinct from the earlier, coarser
   * drift guard so callers can tell the two apart.
   */
  recheckBlocked?: boolean;
};

export type RevertCampaignPricesOptions = {
  admin: any;
  shop: string;
  campaignId?: string;
  batchId?: string;
  retryFailedOnly?: boolean;
  successCampaignStatus?: string;
};

export type RevertCampaignPricesResult = {
  success: boolean;
  terminal: boolean;
  restoredCount: number;
  total: number;
  failedCount: number;
  unrecoverableCount: number;
  /**
   * Rows that were NOT reverted because a newer successful price change owns
   * the variant. Reported separately so no caller can present a superseded
   * revert as a clean success (or as a plain failure).
   */
  supersededCount: number;
  results: RevertResultRow[];
  message: string | null;
};

export type RestoreDecision = {
  action: "restore" | "skip" | "flag" | "protect";
  reason?: string;
};

export type SupersessionCheck = {
  isSuperseded: boolean;
  supersededByHistoryId?: string | null;
  reason?: string;
};

/**
 * Decides what to do with one history row during a revert.
 *
 * PRECEDENCE — the ownership check runs FIRST, before any price comparison.
 * A row that no longer owns the variant must never be "restored" merely because
 * the live price happens to equal the price it once wrote: that coincidental
 * numeric match is exactly the data-integrity bug this exists to stop.
 *
 * The live-price drift check below stays in place as an additional, parallel
 * safety net for rows that ARE still the effective owner.
 */
export function decideRestore(
  oldPrice: number,
  campaignPrice: number | null,
  currentPrice: number,
  supersession?: SupersessionCheck,
): RestoreDecision {
  const tolerance = 0.01;

  // Ownership gate: a superseded row is protected, never restored.
  if (supersession?.isSuperseded) {
    return {
      action: "protect",
      reason:
        supersession.reason ??
        "Superseded by a newer price change for this variant. Revert skipped.",
    };
  }

  // If we don't know what campaign wrote, fall back safely
  if (campaignPrice === null) {
    return { action: "restore", reason: "no_campaign_price_fallback" };
  }

  // Current price matches what campaign wrote — safe to restore
  if (Math.abs(currentPrice - campaignPrice) <= tolerance) {
    return { action: "restore" };
  }

  // Current price already matches old price — already at target
  if (Math.abs(currentPrice - oldPrice) <= tolerance) {
    return { action: "skip", reason: "already_at_target" };
  }

  // Price differs from both — external change detected
  return {
    action: "flag",
    reason: `drift_detected: expected ${campaignPrice}, found ${currentPrice}`,
  };
}

type LiveVariantPrice = {
  price: number;
  compareAtPrice: number | null;
  productId?: string | null;
};

async function fetchLiveVariantPrices(
  admin: any,
  variantGids: string[],
): Promise<Map<string, LiveVariantPrice>> {
  const priceMap = new Map<string, LiveVariantPrice>();
  const BATCH_SIZE = 50;

  for (let i = 0; i < variantGids.length; i += BATCH_SIZE) {
    const batch = variantGids.slice(i, i + BATCH_SIZE);
    try {
      const response = await admin.graphql(
        `query GetCurrentVariantPrices($ids: [ID!]!) {
          nodes(ids: $ids) {
            ... on ProductVariant {
              id
              price
              compareAtPrice
              product {
                id
              }
            }
          }
        }`,
        {
          variables: { ids: batch },
        }
      );

      const data: any = await response.json();
      const nodes = data?.data?.nodes ?? [];

      for (const node of nodes) {
        if (!node || !node.id) continue;
        const parsedPrice = node.price != null ? parseShopifyPrice(String(node.price)) : NaN;
        const parsedCompareAt =
          node.compareAtPrice != null && node.compareAtPrice !== ""
            ? parseShopifyPrice(String(node.compareAtPrice))
            : null;

        if (!Number.isNaN(parsedPrice)) {
          const info: LiveVariantPrice = {
            price: parsedPrice,
            compareAtPrice: Number.isNaN(parsedCompareAt) ? null : parsedCompareAt,
            productId: node.product?.id ?? null,
          };
          priceMap.set(node.id, info);
          priceMap.set(toVariantGid(node.id), info);
        }
      }
    } catch (error: any) {
      console.warn(
        `[REVERT] ⚠️ Failed to fetch live prices batch (${batch.length} variants), falling back to Level 1 behavior:`,
        error?.message || error
      );
    }
  }

  return priceMap;
}

function classifyUnrecoverableReason(message: unknown): string | null {
  const normalized = typeof message === "string" ? message.toLowerCase() : "";
  if (!normalized) return null;
  if (
    normalized.includes("variant") &&
    (normalized.includes("not found") || normalized.includes("does not exist"))
  ) {
    return "Variant no longer exists in Shopify";
  }
  if (
    normalized.includes("product") &&
    (normalized.includes("not found") || normalized.includes("does not exist"))
  ) {
    return "Product resource is no longer accessible";
  }
  if (
    normalized.includes("invalid id") ||
    normalized.includes("invalid global id") ||
    normalized.includes("invalid resource id")
  ) {
    return "Invalid Shopify resource ID";
  }
  if (normalized.includes("not_found") || normalized.includes("not found")) {
    return "Shopify resource not found";
  }
  return null;
}

function toVariantGid(variantId: string) {
  return variantId.startsWith("gid://")
    ? variantId
    : `gid://shopify/ProductVariant/${variantId}`;
}

/**
 * TEST HOOK: invoked exactly once per revert row that is about to attempt a restore,
 * i.e. after the ownership gate, the live-price drift check and the product lookup.
 * It fires BEFORE the Stage 5a pre-write freshness re-check, so a hooked row can still
 * be blocked by that re-check and never reach the Shopify write (hookCalls >= writes).
 * No-op in production (default null). Exists so tests can pause the revert here and
 * interleave a publish. Must never be set by application code.
 */
export type RevertBeforeWriteHook = (record: {
  id: string;
  variantId: string;
}) => Promise<void> | void;
let revertBeforeWriteHook: RevertBeforeWriteHook | null = null;
export function setRevertBeforeWriteHook(
  hook: RevertBeforeWriteHook | null,
): void {
  revertBeforeWriteHook = hook;
}

export async function revertCampaignPrices({
  admin,
  shop,
  campaignId,
  batchId,
  retryFailedOnly = false,
  successCampaignStatus = "reverted",
}: RevertCampaignPricesOptions): Promise<RevertCampaignPricesResult> {
  if (!campaignId && !batchId) {
    throw new Error("No campaignId or batchId provided");
  }

  // Distinction between retry selection and explicit revert fetch (fixed in
  // Task 3 after stamping superseded at publish time broke Scenarios 3/4b):
  //
  //  * "reverted" / "unrecoverable" are excluded from the initial fetch — a
  //    revert for them is truly terminal, there is nothing to report.
  //  * "superseded" rows MUST still be fetched: when a merchant explicitly
  //    reverts a campaign whose rows were superseded at publish time, the
  //    attempt must surface in the results as blocked (superseded: true) —
  //    NOT be silently dropped from the batch. The ownership gate below
  //    flags them; they are never mutated.
  //
  // Scenario 8's requirement is untouched: retryFailedOnly still selects
  // only revertStatus === "failed", so bulk retries can never auto-pick up
  // superseded rows.
  const NOT_REVERTABLE_STATUSES = ["reverted", "unrecoverable"];

  const useCampaignPath = Boolean(campaignId);
  const historyWhere = useCampaignPath
    ? {
        shop,
        campaignId,
        ...(retryFailedOnly
          ? { revertStatus: "failed" }
          : {
              OR: [
                { revertStatus: null },
                { revertStatus: { notIn: NOT_REVERTABLE_STATUSES } },
              ],
            }),
      }
    : {
        batchId,
        ...(retryFailedOnly
          ? { revertStatus: "failed" }
          : {
              OR: [
                { revertStatus: null },
                { revertStatus: { notIn: NOT_REVERTABLE_STATUSES } },
              ],
            }),
      };

  const baseWhere = useCampaignPath ? { shop, campaignId } : { batchId };

  const history = await prisma.priceHistory.findMany({
    where: historyWhere,
    select: {
      id: true,
      variantId: true,
      oldPrice: true,
      newPrice: true,
      productId: true,
      oldCompareAtPrice: true,
      createdAt: true,
      completedAt: true,
      supersededByHistoryId: true,
    },
  });

  if (history.length === 0) {
    const totalHistoryCount = await prisma.priceHistory.count({ where: baseWhere });
    const unrecoverableCount = await prisma.priceHistory.count({
      where: {
        ...baseWhere,
        revertStatus: "unrecoverable",
      },
    });

    if (totalHistoryCount > 0) {
      return {
        success: false,
        terminal: true,
        restoredCount: 0,
        total: 0,
        failedCount: 0,
        unrecoverableCount,
        supersededCount: 0,
        message:
          unrecoverableCount > 0
            ? "This campaign can no longer be reverted."
            : "No retryable revert actions remain.",
        results: [],
      };
    }

    throw new Error(useCampaignPath ? "No history found for this campaign" : "No history found for this batch");
  }

  // ── Ownership resolution (Task 2) ──────────────────────────────────────────
  // A row may only be reverted while it is still the EFFECTIVE owner of its
  // variant's price. Siblings are looked up for the whole SHOP, not just this
  // campaign, because the change that took ownership away normally comes from a
  // different campaign, a scheduled job or a manual apply.
  //
  // Legacy rows have supersededByHistoryId = NULL, so NULL is never trusted as
  // proof of ownership: a row whose variant has a newer completed sibling is
  // protected at read time. That is the "do not blindly trust null" approach —
  // no retroactive backfill rewrites historical rows.
  //
  // The query is scoped to the exact variants this revert touches, so it stays
  // bounded by the size of the campaign.
  const ownedVariantIdForms = collectVariantIdForms(
    history.map((record) => record.variantId)
  );
  const siblingRows = ownedVariantIdForms.length
    ? await prisma.priceHistory.findMany({
        where: { shop, variantId: { in: ownedVariantIdForms } },
        select: {
          id: true,
          variantId: true,
          createdAt: true,
          completedAt: true,
          supersededByHistoryId: true,
        },
      })
    : [];

  const ownershipRows: HistoryOwnershipRow[] = siblingRows.map((row) => ({
    id: row.id,
    variantId: canonicalVariantId(row.variantId),
    createdAt: row.createdAt,
    completedAt: row.completedAt,
    supersededByHistoryId: row.supersededByHistoryId,
  }));
  const effectiveOwnerByVariant = resolveEffectiveOwnerByVariant(ownershipRows);

  // Pre-fetch live Shopify prices for drift detection and compareAtPrice restore
  const uniqueVariantGids = Array.from(
    new Set(history.map((record) => toVariantGid(record.variantId)))
  );
  const livePricesMap = await fetchLiveVariantPrices(admin, uniqueVariantGids);

  // ── Stage 5a: pre-write freshness re-check ────────────────────────────────
  //
  // The pre-fetch above happens ONCE, before the row loop. Between that read
  // and the actual Shopify write for a given row, another operation can commit
  // a newer price for the same variant. Scenarios 14 and 15 both reproduce
  // this:
  //
  //   * S14 — a publish completes end-to-end (Shopify write AND ledger write)
  //           during the window. Re-reading ownership would catch it.
  //   * S15 — a publish's Shopify write lands but its ledger write has NOT yet
  //           been committed. The ledger still names THIS campaign as owner, so
  //           an ownership-only re-check would STILL authorize the restore.
  //           Only re-reading the live price catches this in-flight case.
  //
  // So immediately before each write we do BOTH, and treat either divergence as
  // a block:
  //   (a) re-fetch the live price for THAT ROW'S variant ONLY, freshly, via
  //       fetchFreshLivePriceForVariant, and re-run decideRestore against it,
  //       and
  //   (b) re-read ownership for that variant from the DB — in case a newer
  //       row was inserted while we iterated.
  //
  // NO CACHING. Each row that reaches a restore issues its own single-variant
  // price query. A per-product cache (the first draft of this change) was
  // removed because it let row N be judged against a price read BEFORE rows
  // 1..N-1 wrote — a strictly larger window than the one being closed, i.e. the
  // bug would reappear for every row after the first of each product.
  //
  // QUERY COST: exactly one extra Shopify query per row that reaches a restore.
  // A 26-variant revert where all 26 rows restore costs 26 extra queries; a
  // 300-variant revert costs up to 300. This is a real latency cost, accepted
  // deliberately in exchange for a per-row window that is genuinely narrow. If
  // this becomes a problem the correct fix is to batch the RE-CHECK AND THE
  // WRITES TOGETHER (fetch a batch, write that batch, then fetch the next) —
  // NOT to cache prices across writes, which is the bug this comment documents.
  //
  // RESIDUAL WINDOW (documented, not eliminated): for each row, the re-check
  // and that row's write remain two separate operations with one Shopify round
  // trip between them, and there is no compare-and-swap on the mutation. A
  // publish that commits entirely inside that final round trip can still be
  // overwritten. The window is narrowed from "the whole row loop" to "one
  // Shopify call, per row" — not closed. Closing it would require a
  // compare-and-swap/optimistic-concurrency token on the Shopify price mutation
  // (Shopify exposes no such primitive for price) or holding a DB lock across
  // the network call, which trades a narrow race for long-lived row locks and
  // blocked concurrent publishes. That trade is deliberately NOT taken here.
  //
  /**
   * Fetches the live price for EXACTLY ONE variant, immediately before that
   * variant's write. No caching, no reuse across rows.
   *
   * WHY NO CACHE (this is load-bearing, not an optimisation choice): a row's
   * re-check must judge the price as it is at the moment of THAT row's write.
   * A shared per-product cache would let row N be judged against a price read
   * before rows 1..N-1 wrote, which is a strictly LARGER window than the one we
   * are closing — i.e. it would reintroduce the bug for every row after the
   * first of each product. So the cache was removed deliberately.
   *
   * Returns null when the price could not be read or parsed. Callers MUST treat
   * null as "block this row", never as "fall back to the pre-fetched value".
   */
  async function fetchFreshLivePriceForVariant(
    variantGid: string
  ): Promise<LiveVariantPrice | null> {
    try {
      const map = await fetchLiveVariantPrices(admin, [variantGid]);
      // fetchLiveVariantPrices only inserts entries it could parse; a missing
      // entry means the variant was not returned (deleted) or the response was
      // unparseable. Either way we cannot verify, so return null to block.
      return map.get(variantGid) ?? null;
    } catch (err) {
      console.warn(
        `[REVERT] ⚠️ Fresh live-price re-check failed for variant ${variantGid} — row will be blocked, not blindly restored`,
        err
      );
      return null;
    }
  }

  const mutation = `
    mutation productVariantsBulkUpdate($productId: ID!, $variants: [ProductVariantsBulkInput!]!) {
      productVariantsBulkUpdate(productId: $productId, variants: $variants) {
        productVariants {
          id
          price
          compareAtPrice
        }
        userErrors {
          field
          message
        }
      }
    }
  `;

  const results: RevertResultRow[] = [];

  for (const record of history as HistoryRecord[]) {
    const variantGid = toVariantGid(record.variantId);
    const liveVariant = livePricesMap.get(variantGid);

    const campaignPrice =
      record.newPrice != null && Number.isFinite(record.newPrice)
        ? Number(record.newPrice)
        : null;

    // ── Ownership gate (Task 2) — runs FIRST ────────────────────────────────
    // Ownership is a structural fact about the ledger, so it is evaluated
    // before anything Shopify returns. A superseded row is flagged, never
    // price-compared, so a coincidental numeric match can no longer trigger a
    // restore that overwrites a later operation's price.
    const protection = resolveHistoryProtection(
      {
        id: record.id,
        variantId: canonicalVariantId(record.variantId),
        createdAt: record.createdAt ?? new Date(0),
        completedAt: record.completedAt ?? null,
        supersededByHistoryId: record.supersededByHistoryId ?? null,
      },
      effectiveOwnerByVariant.get(canonicalVariantId(record.variantId))
    );

    if (protection.protected) {
      // Number.NaN is never inspected: decideRestore returns "protect" from the
      // supersession branch before any price comparison happens.
      const decision = decideRestore(record.oldPrice, campaignPrice, Number.NaN, {
        isSuperseded: true,
        supersededByHistoryId: protection.supersededByHistoryId,
        reason: protection.reason,
      });

      console.warn("[REVERT] 🛡️ superseded row protected — no price change", {
        variantId: record.variantId,
        historyId: record.id,
        supersededByHistoryId: protection.supersededByHistoryId,
        kind: protection.kind,
      });

      results.push({
        id: record.id,
        variantId: record.variantId,
        success: false,
        superseded: true,
        error: decision.reason,
      });
      continue;
    }

    // SAFETY HOTFIX (Task 1): if the live Shopify price cannot be fetched for a
    // variant, we MUST NOT blindly restore oldPrice. Previously the code fell
    // back to `currentPrice = record.oldPrice` and force-restored, which could
    // overwrite a newer change (e.g. a newer campaign's revert target) on a
    // transient API failure. Now the row is skipped and flagged instead.
    const liveFetchFailed = !liveVariant || Number.isNaN(liveVariant.price);

    if (liveFetchFailed) {
      const skipReason =
        "Live price could not be fetched from Shopify. Revert skipped for this variant for safety — manual review required.";
      console.warn(
        `[REVERT] ⚠️ Live price not available for variant ${record.variantId} (${variantGid}) — skipping revert (no blind restore)`
      );
      results.push({
        id: record.id,
        variantId: record.variantId,
        success: false,
        error: skipReason,
      });
      continue;
    }

    const currentPrice = liveVariant.price;

    // Live-price drift check — the parallel safety net for rows that are still
    // the effective owner (ownership was already resolved above).
    const decision = decideRestore(record.oldPrice, campaignPrice, currentPrice);

    console.log("[REVERT] variant decision", {
      variantId: record.variantId,
      action: decision.action,
      reason: decision.reason,
      oldPrice: record.oldPrice,
      campaignPrice,
      currentPrice,
    });

    if (decision.action === "skip") {
      results.push({
        id: record.id,
        variantId: record.variantId,
        success: true,
      });
      continue;
    }

    if (decision.action === "flag") {
      const driftReason = `Price drift detected. Expected ${campaignPrice}, found ${currentPrice}. Manual review required.`;
      results.push({
        id: record.id,
        variantId: record.variantId,
        success: false,
        error: driftReason,
      });
      continue;
    }

    // action is "restore"
    try {
      let productId = record.productId || liveVariant?.productId;
      if (!productId) {
        const variantQuery = await admin.graphql(`
          {
            productVariant(id: "${variantGid}") {
              product {
                id
              }
            }
          }
        `);

        const variantData = await variantQuery.json();
        productId = variantData?.data?.productVariant?.product?.id;
      }

      if (!productId) {
        const reason = "Product resource is no longer accessible";
        results.push({
          id: record.id,
          variantId: record.variantId,
          success: false,
          error: reason,
          unrecoverableReason: reason,
        });
        continue;
      }

      // TEST HOOK: fire BEFORE the Stage 5a re-check, so pausing here
      // represents "this row is about to do its freshness re-check and then
      // write". Tests that pause here and interleave a publish are therefore
      // exercising the real pre-check→write window, not a window that the
      // re-check has already closed. No-op in production.
      await revertBeforeWriteHook?.(record);

      // ── Stage 5a: fresh pre-write re-check ───────────────────────────────
      // Runs IMMEDIATELY before this row's mutation and reads ONLY this row's
      // variant — no cache, no reuse (see fetchFreshLivePriceForVariant for why
      // reuse would widen the very window we are closing). Closes the race that
      // scenarios 14 and 15 exploit. Cost: exactly one Shopify query per row
      // that reaches a restore; protected/flagged/skipped rows pay nothing.
      //
      // (a) Re-evaluate DRIFT against the FRESH live price, not the pre-fetched
      //     one. This is the check that catches an in-flight publish (S15): the
      //     storefront already shows the newer price even though the ledger
      //     does not yet name the newer owner.
      const freshLive = await fetchFreshLivePriceForVariant(variantGid);

      if (freshLive === null) {
        const reason =
          "Live price could not be re-verified immediately before restore. " +
          "Revert skipped for this variant for safety — manual review required.";
        console.warn(
          "[REVERT] 🛡️ fresh live-price re-check unavailable — blocking restore",
          { variantId: record.variantId, historyId: record.id }
        );
        results.push({
          id: record.id,
          variantId: record.variantId,
          success: false,
          error: reason,
          recheckBlocked: true,
        });
        continue;
      }

      const freshCurrentPrice = freshLive.price;
      const freshDecision = decideRestore(
        record.oldPrice,
        campaignPrice,
        freshCurrentPrice
      );

      if (freshDecision.action !== "restore") {
        // A divergence appeared between the pre-fetch and now. Flag it with a
        // DISTINCT reason so it is distinguishable from the ordinary drift
        // guard (which fired earlier against the stale pre-fetched value).
        const recheckReason =
          freshDecision.action === "flag"
            ? `Price changed during revert (re-check): expected ${campaignPrice}, found ${freshCurrentPrice}. ` +
              "A newer price change landed while this revert was running — skipped to avoid overwriting it. Manual review required."
            : `Price changed during revert (re-check): the variant no longer matches this campaign (expected ${campaignPrice}, found ${freshCurrentPrice}). Skipped.`;

        console.warn(
          "[REVERT] 🛡️ pre-write re-check blocked restore (live price moved)",
          {
            variantId: record.variantId,
            historyId: record.id,
            expected: campaignPrice,
            foundAtRecheck: freshCurrentPrice,
            foundAtPrefetch: currentPrice,
          }
        );

        results.push({
          id: record.id,
          variantId: record.variantId,
          success: false,
          error: recheckReason,
          recheckBlocked: true,
        });
        continue;
      }

      // (b) Re-read OWNERSHIP fresh from the DB. This catches S14 (a publish
      //     that completed its ledger write during the window). It does NOT
      //     catch S15 — that is why (a) exists — but it is cheap and covers
      //     the ledger-visible case without a lock.
      const freshOwnershipRows = await prisma.priceHistory.findMany({
        where: { shop, variantId: { in: collectVariantIdForms([record.variantId]) } },
        select: {
          id: true,
          variantId: true,
          createdAt: true,
          completedAt: true,
          supersededByHistoryId: true,
        },
      });
      const freshOwnership = resolveEffectiveOwnerByVariant(
        freshOwnershipRows.map((row) => ({
          id: row.id,
          variantId: canonicalVariantId(row.variantId),
          createdAt: row.createdAt,
          completedAt: row.completedAt,
          supersededByHistoryId: row.supersededByHistoryId,
        }))
      ).get(canonicalVariantId(record.variantId));

      if (freshOwnership && freshOwnership.id !== record.id) {
        const recheckReason =
          `A newer price change was recorded for this variant while the revert was running ` +
          `(history: ${freshOwnership.id}). Revert skipped to avoid overwriting it. Manual review required.`;

        console.warn(
          "[REVERT] 🛡️ pre-write re-check blocked restore (ownership changed)",
          {
            variantId: record.variantId,
            historyId: record.id,
            freshOwnerId: freshOwnership.id,
          }
        );

        results.push({
          id: record.id,
          variantId: record.variantId,
          success: false,
          error: recheckReason,
          superseded: true,
          supersededByHistoryId: freshOwnership.id,
        });
        continue;
      }

      const hasOldCompareAtPrice =
        record.oldCompareAtPrice != null &&
        Number.isFinite(record.oldCompareAtPrice);

      if (!hasOldCompareAtPrice) {
        console.log("[REVERT] compareAtPrice not available — price only restored");
      }

      const variantInput: {
        id: string;
        price: string;
        compareAtPrice?: string | null;
      } = {
        id: variantGid,
        price: record.oldPrice.toFixed(2),
      };

      if (hasOldCompareAtPrice) {
        variantInput.compareAtPrice = Number(record.oldCompareAtPrice).toFixed(2);
      }

      const response = await admin.graphql(mutation, {
        variables: {
          productId,
          variants: [variantInput],
        },
      });

      const data = await response.json();
      const userErrors = data?.data?.productVariantsBulkUpdate?.userErrors;

      if (userErrors && userErrors.length > 0) {
        const rawError = userErrors[0].message;
        const unrecoverableReason = classifyUnrecoverableReason(rawError);
        results.push({
          id: record.id,
          variantId: record.variantId,
          success: false,
          error: rawError,
          unrecoverableReason: unrecoverableReason ?? undefined,
        });
      } else {
        results.push({
          id: record.id,
          variantId: record.variantId,
          success: true,
        });
      }
    } catch (error: any) {
      const unrecoverableReason = classifyUnrecoverableReason(error.message);
      results.push({
        id: record.id,
        variantId: record.variantId,
        success: false,
        error: error.message,
        unrecoverableReason: unrecoverableReason ?? undefined,
      });
    }
  }

  const successCount = results.filter((row) => row.success).length;
  const successfulHistoryIds = results.filter((row) => row.success).map((row) => row.id);
  const supersededResults = results.filter((row) => row.superseded === true);
  const supersededHistoryIds = supersededResults.map((row) => row.id);
  // Failures exclude protected rows — a superseded row neither succeeded nor
  // failed, and conflating the two is what let the ledger lie.
  const failCount = results.length - successCount - supersededHistoryIds.length;
  const unrecoverableByHistoryId = new Map<string, string>();
  for (const row of results) {
    if (row.unrecoverableReason) {
      unrecoverableByHistoryId.set(row.id, row.unrecoverableReason);
    }
  }
  const unrecoverableHistoryIds = [...unrecoverableByHistoryId.keys()];
  const failedResults = results.filter(
    (row) =>
      !row.success &&
      row.superseded !== true &&
      !unrecoverableByHistoryId.has(row.id)
  );
  const failedHistoryIds = failedResults.map((row) => row.id);

  if (successfulHistoryIds.length > 0) {
    await prisma.priceHistory.updateMany({
      where: { id: { in: successfulHistoryIds } },
      data: {
        revertStatus: "reverted",
        revertedAt: new Date(),
        revertFailureReason: null,
      },
    });
  }

  for (const failedRow of failedResults) {
    const reason = failedRow.error ?? "Failed to revert price";
    try {
      await prisma.priceHistory.update({
        where: { id: failedRow.id },
        data: {
          revertStatus: "failed",
          revertFailureReason: reason,
        },
      });
    } catch {
      await prisma.priceHistory.updateMany({
        where: { id: failedRow.id },
        data: { revertStatus: "failed" },
      });
    }
  }

  if (supersededHistoryIds.length > 0) {
    // The revert was BLOCKED because a newer change owns the variant. That is
    // a distinct, honest ledger state — never a success and never a plain
    // failure — so "Reverted: 1 / Failed: 0" can no longer be shown for it.
    const reasonByHistoryId = new Map(
      supersededResults.map((row) => [
        row.id,
        row.error ?? "Superseded by a newer price change for this variant.",
      ])
    );
    for (const historyId of supersededHistoryIds) {
      await prisma.priceHistory.update({
        where: { id: historyId },
        data: {
          revertStatus: "superseded",
          revertFailureReason: reasonByHistoryId.get(historyId) ?? null,
          revertedAt: null,
        },
      });
    }
  }

  for (const historyId of unrecoverableHistoryIds) {
    const reason = unrecoverableByHistoryId.get(historyId) ?? "Shopify resource not found";
    try {
      await prisma.$executeRawUnsafe(
        `UPDATE "PriceHistory"
         SET "revertStatus" = $1,
             "revertFailureReason" = $2
         WHERE "id" = $3`,
        "unrecoverable",
        reason,
        historyId
      );
    } catch {
      await prisma.priceHistory.updateMany({
        where: { id: historyId },
        data: { revertStatus: "unrecoverable" },
      });
    }
  }

  if (
    campaignId &&
    (successCount > 0 ||
      unrecoverableHistoryIds.length > 0 ||
      failedHistoryIds.length > 0 ||
      supersededHistoryIds.length > 0)
  ) {
    const nextCampaignStatus =
      unrecoverableHistoryIds.length > 0 && failedHistoryIds.length === 0 && successCount === 0
        ? "unrecoverable"
        : failCount > 0 || supersededHistoryIds.length > 0
          ? "partial"
          : successCampaignStatus;

    await prisma.campaign.updateMany({
      where: { id: campaignId, shop },
      data: { status: nextCampaignStatus },
    });
  }

  return {
    success: successCount > 0,
    terminal: false,
    restoredCount: successCount,
    total: history.length,
    failedCount: failedHistoryIds.length,
    unrecoverableCount: unrecoverableHistoryIds.length,
    supersededCount: supersededHistoryIds.length,
    results,
    message:
      successCount > 0 && unrecoverableHistoryIds.length > 0
        ? `${successCount} products reverted. ${unrecoverableHistoryIds.length} product${
            unrecoverableHistoryIds.length === 1 ? "" : "s"
          } could not be reverted.`
        : null,
  };
}
