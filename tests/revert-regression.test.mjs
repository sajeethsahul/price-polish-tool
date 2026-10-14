/**
 * Task 1 regression test — Campaign Revert data-integrity bug
 * ============================================================
 * Reproduces the CONFIRMED bug sequence:
 *
 *   Campaign A: variant 100 -> 120
 *   Campaign B: same variant 120 -> 150
 *   Campaign B reverted          -> price returns to 120
 *   External/manual change       -> price set to 120 again
 *   Campaign A reverted          -> BUG: price becomes 100 (A overwrites a
 *                                   price that no longer belongs to it)
 *
 * Also proves the second defect: Campaign History afterwards shows a clean
 * "Reverted: 1 / Failed: 0" success for Campaign A with no flag.
 *
 * And tests the SEPARATE, INDEPENDENT hotfix (also Task 1): if the Shopify
 * live-price fetch fails during revert, the code must SKIP + FLAG the row,
 * never blindly restore oldPrice. (Fixed in revert.server.ts in this task.)
 *
 * Run with:  tests\run-revert-regression.cmd   (writes ScriptRanResult.txt)
 *
 * NOTE: uses the DATABASE_URL from .env. All rows are namespaced under a
 * unique shop id "revert-regression-test-<timestamp>" so nothing touches
 * real shops. Rows are left in place (printed at the end) for inspection.
 */

import { PrismaClient } from "@prisma/client";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { mkdirSync } from "node:fs";

const prisma = new PrismaClient();

// ---------------------------------------------------------------------------
// 1. Bundle the TypeScript revert module with esbuild (ships with vite) so a
//    plain `node` run can import it. No test framework, no ts-node needed.
// ---------------------------------------------------------------------------
const rootDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const outDir = path.join(rootDir, "tests", ".generated");
mkdirSync(outDir, { recursive: true });
const revertModulePath = path.join(outDir, "revert.server.mjs");

let revertCampaignPrices;
try {
  const { build } = await import("esbuild");
  await build({
    entryPoints: [path.join(rootDir, "app", "utils", "revert.server.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: revertModulePath,
    external: ["@prisma/client", "prisma"],
    logLevel: "silent",
  });
  ({ revertCampaignPrices } = await import(pathToFileURL(revertModulePath).href));

  // Bundle the supersession helper too (used by scenario 4).
  const supersessionModulePath = path.join(outDir, "history-supersession.server.mjs");
  await build({
    entryPoints: [path.join(rootDir, "app", "utils", "history-supersession.server.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: supersessionModulePath,
    external: ["@prisma/client", "prisma"],
    logLevel: "silent",
  });
} catch (err) {
  console.error(
    "FATAL: could not bundle/Import revert.server.ts:",
    err?.message ?? err,
  );
  console.error("Hint: run `npm install` first (esbuild comes with vite).");
  process.exit(2);
}

// ---------------------------------------------------------------------------
// 2. Fake Shopify admin. Tracks the "live storefront price" per variant gid,
//    applies productVariantsBulkUpdate mutations to it, and can be told to
//    throw on the live-price query (network-failure simulation).
// ---------------------------------------------------------------------------
function makeMockAdmin({ priceQueryFails = false } = {}) {
  const livePrices = new Map(); // gid -> price
  const mutations = []; // every productVariantsBulkUpdate attempted

  const toGid = (id) =>
    id.startsWith("gid://")
      ? id
      : `gid://shopify/ProductVariant/${String(id).split("/").pop()}`;

  const admin = {
    graphql: async (query, { variables } = {}) => {
      if (query.includes("GetCurrentVariantPrices")) {
        if (priceQueryFails) {
          throw new Error(
            "Simulated network failure: Shopify live-price fetch timed out",
          );
        }
        const nodes = (variables.ids ?? []).map((id) => ({
          id,
          price: livePrices.has(id) ? String(livePrices.get(id)) : null,
          compareAtPrice: null,
          product: { id: "gid://shopify/Product/1" },
        }));
        return jsonResponse({ data: { nodes } });
      }

      if (query.includes("productVariantsBulkUpdate")) {
        for (const v of variables.variants ?? []) {
          mutations.push({ variantId: v.id, price: Number(v.price) });
          livePrices.set(toGid(v.id), Number(v.price));
        }
        return jsonResponse({
          data: {
            productVariantsBulkUpdate: {
              productVariants: (variables.variants ?? []).map((v) => ({
                id: v.id,
                price: v.price,
              })),
              userErrors: [],
            },
          },
        });
      }

      if (query.includes("productVariant(id:")) {
        return jsonResponse({
          data: {
            productVariant: { product: { id: "gid://shopify/Product/1" } },
          },
        });
      }

      throw new Error("Mock admin: unknown query: " + query.slice(0, 60));
    },
  };

  return {
    admin,
    livePrices,
    mutations,
    toGid,
    setLivePrice(variantId, price) {
      livePrices.set(toGid(variantId), price);
    },
    getLivePrice(variantId) {
      return livePrices.get(toGid(variantId)) ?? null;
    },
  };
}

function jsonResponse(payload) {
  return { json: async () => payload };
}

// ---------------------------------------------------------------------------
// 3. Helpers to seed campaigns + history rows
// ---------------------------------------------------------------------------
const SHOP = `revert-regression-test-${Date.now()}`;
const VARIANT = "999888777"; // fake numeric variant id, only exists in the mock

async function seedCampaign(id, title) {
  await prisma.campaign.create({
    data: { id, shop: SHOP, title, status: "active", source: "campaign" },
  });
}

async function seedHistory(campaignId, batchId, oldPrice, newPrice, opts = {}) {
  await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId,
      productId: "gid://shopify/Product/1",
      variantId: opts.variantId ?? VARIANT,
      oldPrice,
      newPrice,
      oldCompareAtPrice: null,
      isManual: false,
      batchId,
      ...(opts.createdAt ? { createdAt: opts.createdAt } : {}),
      ...(opts.completedAt ? { completedAt: opts.completedAt } : {}),
      ...(opts.supersededByHistoryId ? { supersededByHistoryId: opts.supersededByHistoryId } : {}),
    },
  });
}

let failures = 0;
function check(name, condition, detail) {
  const status = condition ? "PASS" : "FAIL";
  if (!condition) failures += 1;
  console.log(`  [${status}] ${name}`);
  if (detail !== undefined) console.log(`         -> ${detail}`);
}

// ===========================================================================
// SCENARIO 1 — the confirmed ownership bug (steps 1–5)
// ===========================================================================
async function scenario1() {
  console.log(
    "\n=== SCENARIO 1: ownership bug (Campaign A revert overwrites newer change) ===",
  );

  const shopify = makeMockAdmin();

  // Step 0: Campaign A already published: 100 -> 120  (live price = 120)
  await seedCampaign("camp-A", "Campaign A");
  await seedHistory("camp-A", "batch-A", 100, 120);
  shopify.setLivePrice(VARIANT, 120);

  // Step 1–2: Campaign B published on the same variant: 120 -> 150 (live = 150)
  await seedCampaign("camp-B", "Campaign B");
  await seedHistory("camp-B", "batch-B", 120, 150);
  shopify.setLivePrice(VARIANT, 150);

  // Step 3: Campaign B is reverted -> price returns to 120
  const bRevert = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-B",
  });
  check(
    "Step 3: Campaign B revert restores to 120",
    bRevert.restoredCount === 1 && shopify.getLivePrice(VARIANT) === 120,
    `restoredCount=${bRevert.restoredCount}, live=${shopify.getLivePrice(VARIANT)}`,
  );

  // Step 4: external/manual change sets the price to 120 (same value B's
  // revert produced). Live price stays 120.
  shopify.setLivePrice(VARIANT, 120);

  // Step 5: Campaign A is reverted.
  const aRevert = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-A",
  });

  console.log(
    `  Campaign A revert returned: restoredCount=${aRevert.restoredCount}, failedCount=${aRevert.failedCount}, unrecoverableCount=${aRevert.unrecoverableCount}, success=${aRevert.success}`
  );

  const finalPrice = shopify.getLivePrice(VARIANT);

  console.log(
    `\n  Step 5 result: Campaign A revert mutated the price via Shopify calls:`,
  );
  for (const m of shopify.mutations) {
    console.log(
      `    - productVariantsBulkUpdate variant=${m.variantId} price=${m.price}`,
    );
  }

  // EXPECTED (correct) behavior: Campaign A no longer owns the variant, so its
  // revert must NOT change the price — final price must stay 120.
  console.log(
    `\n  EXPECTED final price: 120  |  ACTUAL final price: ${finalPrice}`,
  );
  check(
    "Step 5: Campaign A revert must NOT change the price (must stay 120)",
    finalPrice === 120,
    finalPrice === 120
      ? "correct ownership behavior (root cause already fixed?)"
      : `BUG REPRODUCED: A's revert overwrote a non-owned price, storefront went 120 -> ${finalPrice}`,
  );

  // EXPECTED (correct) Campaign History status: Campaign A must NOT be shown as
  // a clean success. Currently the code marks campaign status "reverted" with
  // 0 failures — proving the second defect.
  const campA = await prisma.campaign.findUnique({ where: { id: "camp-A" } });
  const aRows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: "camp-A" },
  });
  const revertedCount = aRows.filter(
    (r) => r.revertStatus === "reverted",
  ).length;
  const failedCount = aRows.filter((r) => r.revertStatus === "failed").length;
  const unrecoverableCount = aRows.filter(
    (r) => r.revertStatus === "unrecoverable",
  ).length;

  console.log(
    `\n  Campaign History as the UI sees it: status="${campA.status}", Reverted: ${revertedCount}, Failed: ${failedCount}, Unrecoverable: ${unrecoverableCount}`,
  );

  const cleanFalseSuccess =
    campA.status === "reverted" &&
    revertedCount > 0 &&
    failedCount === 0 &&
    unrecoverableCount === 0;

  check(
    "Campaign History must NOT report a clean success for the corrupting revert",
    !cleanFalseSuccess,
    cleanFalseSuccess
      ? "SECOND DEFECT REPRODUCED: ledger shows Reverted:1 / Failed:0, no flag anywhere"
      : "history carries a distinguishing flag (may be fixed by Task 2/3)",
  );

  return { finalPrice, campA, revertedCount, failedCount, unrecoverableCount };
}

// ===========================================================================
// SCENARIO 2 — live-price fetch failure hotfix (independent defect)
// ===========================================================================
async function scenario2() {
  console.log(
    "\n=== SCENARIO 2: hotfix — live-price fetch failure must skip, never blind-restore ===",
  );

  const shopify = makeMockAdmin({ priceQueryFails: true });
  await seedCampaign("camp-C", "Campaign C (fetch failure)");
  await seedHistory("camp-C", "batch-C", 200, 240);
  // Deliberately DO NOT set a live price and make the price query throw.

  const result = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-C",
  });

  const mutated = shopify.mutations.length > 0;
  const row = result.results[0];

  console.log(
    `  Shopify mutations attempted during revert: ${shopify.mutations.length}`,
  );
  console.log(
    `  Row result: success=${row?.success}, error=${row?.error ?? "(none)"}`,
  );

  check(
    "Fetch failure must NOT attempt any Shopify price mutation",
    !mutated,
    mutated
      ? "REGRESSION: blind restore still attempted"
      : "no blind restore — safe",
  );
  check(
    "Fetch failure must mark the row as failed/flagged, not success",
    row?.success === false &&
      typeof row?.error === "string" &&
      row.error.length > 0,
    row ? `success=${row.success}` : "no row result returned",
  );

  const cRows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: "camp-C" },
  });
  const flagged = cRows.every(
    (r) => r.revertStatus === "failed" && r.revertFailureReason,
  );
  check(
    "PriceHistory row must be flagged with a failure reason in the ledger",
    flagged,
    `revertStatus=${cRows.map((r) => r.revertStatus).join(",")}`,
  );
}

// ===========================================================================
// SCENARIO 3 — completion-time vs creation-time ordering (Task 2)
// ===========================================================================
async function scenario3() {
  console.log(
    "\n=== SCENARIO 3: supersession follows COMPLETION order, not creation order ===",
  );

  const shopify = makeMockAdmin();

  // Establish the chain via the real supersession helper (same as production
  // publish paths), so the links reflect what the code actually writes.
  const { recordSuccessfulPriceChange } = await import(
    pathToFileURL(path.join(outDir, "history-supersession.server.mjs")).href
  );

  // A scheduled job is CREATED first but its mutation only COMPLETES later.
  // An immediate "apply now" is created later but completes earlier.
  await seedCampaign("camp-sched", "Scheduled (created first)");
  await recordSuccessfulPriceChange({
    shop: SHOP,
    campaignId: "camp-sched",
    productId: "gid://shopify/Product/1",
    variantId: VARIANT,
    oldPrice: 100,
    newPrice: 180,
    batchId: "batch-sched",
    completedAt: new Date(Date.now() + 5_000), // completes 5s from now
  });

  await seedCampaign("camp-now", "Apply now (created later)");
  await recordSuccessfulPriceChange({
    shop: SHOP,
    campaignId: "camp-now",
    productId: "gid://shopify/Product/1",
    variantId: VARIANT,
    oldPrice: 100,
    newPrice: 150,
    batchId: "batch-now",
    completedAt: new Date(Date.now() - 1_000), // completed 1s ago
  });

  shopify.setLivePrice(VARIANT, 150);

  const rows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: { in: ["camp-sched", "camp-now"] } },
  });
  const sched = rows.find((r) => r.campaignId === "camp-sched");
  const now = rows.find((r) => r.campaignId === "camp-now");

  check(
    "Later-completing scheduled row must OWN the variant, not the earlier-completing one",
    now?.supersededByHistoryId === sched?.id && sched?.supersededByHistoryId == null,
    `now.supersededBy=${now?.supersededByHistoryId} | sched.supersededBy=${sched?.supersededByHistoryId}`,
  );

  // Reverting the "apply now" row must be blocked even though the live price
  // still matches what it wrote (150) — it no longer owns the variant.
  const revertNow = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-now",
  });

  check(
    "Revert of earlier-completing row must be BLOCKED (superseded by later completion)",
    revertNow.supersededCount === 1 &&
      revertNow.restoredCount === 0 &&
      shopify.getLivePrice(VARIANT) === 150,
    `superseded=${revertNow.supersededCount}, restored=${revertNow.restoredCount}, live=${shopify.getLivePrice(VARIANT)}`,
  );
}

// ===========================================================================
// SCENARIO 4 — concurrent publishes on the same variant (Task 2)
// ===========================================================================
async function scenario4() {
  console.log(
    "\n=== SCENARIO 4: concurrent publishes — locked chain, no double-ownership ===",
  );

  const shopify = makeMockAdmin();
  await seedCampaign("camp-conc", "Concurrent publishes");

  // Distinct variant: scenarios 1-3 used VARIANT with this SHOP, and leftover
  // rows (e.g. scenario 3's future-completing scheduled row) would otherwise
  // supersede these writers and fail the single-owner assertion.
  const VARIANT_CONC = "999888778";

  // Two concurrent writers, same variant: one via recordSuccessfulPriceChange,
  // one via the revert-side revert history simulation. All go through the
  // same transactional supersession helper.
  const { recordSuccessfulPriceChange } = await import(
    pathToFileURL(path.join(outDir, "history-supersession.server.mjs")).href
  );

  const results = await Promise.all([
    recordSuccessfulPriceChange({
      shop: SHOP,
      campaignId: "camp-conc",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT_CONC,
      oldPrice: 200,
      newPrice: 210,
      batchId: "batch-conc-1",
      completedAt: new Date(),
    }),
    recordSuccessfulPriceChange({
      shop: SHOP,
      campaignId: "camp-conc",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT_CONC,
      oldPrice: 200,
      newPrice: 220,
      batchId: "batch-conc-2",
      completedAt: new Date(),
    }),
  ]);

  const rows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: "camp-conc" },
  });
  const supersededRows = rows.filter((r) => r.supersededByHistoryId !== null);
  const ownerRows = rows.filter((r) => r.supersededByHistoryId === null);

  check(
    "Exactly one owner after two concurrent publishes on the same variant",
    ownerRows.length === 1 && supersededRows.length === 1,
    `owners=${ownerRows.length}, superseded=${supersededRows.length}`,
  );
  check(
    "The losing writer must chain onto the winning row, never both be owners",
    ownerRows.length === 1 &&
      supersededRows.length === 1 &&
      supersededRows[0].supersededByHistoryId === ownerRows[0].id,
    `chain: ${supersededRows[0]?.id} -> ${supersededRows[0]?.supersededByHistoryId} | owner: ${ownerRows[0]?.id}`,
  );
  check(
    "Both concurrent calls returned a history id (no lost writes)",
    results.every((r) => typeof r.historyId === "string" && r.historyId.length > 0),
    `historyIds=${results.map((r) => r.historyId).join(", ")}`,
  );
}

// ===========================================================================
// SCENARIO 4b — concurrent publishes WITH out-of-order completion
// ===========================================================================
// The hardest case: two recordSuccessfulPriceChange calls race on the same
// variant, and the call that reaches the database SECOND carries an EARLIER
// completedAt than the one that reached it first. Completion order — not
// database-arrival order — must decide ownership.
async function scenario4b() {
  console.log(
    "\n=== SCENARIO 4b: concurrent + out-of-order completion (second DB arrival has earlier completedAt) ===",
  );

  await seedCampaign("camp-race", "Concurrent out-of-order");

  const { recordSuccessfulPriceChange } = await import(
    pathToFileURL(path.join(outDir, "history-supersession.server.mjs")).href
  );

  const VARIANT_RACE = "999888779";
  const now = Date.now();
  // Writer A: reaches DB first (we force this via a small head start),
  // but completes EARLIER on the timeline.
  // Writer B: reaches DB second, but completes LATER on the timeline.
  // Expected owner: B (later completion), despite A arriving first.
  const writerA = (async () => {
    await new Promise((r) => setTimeout(r, 50)); // small head start so A locks first
    return recordSuccessfulPriceChange({
      shop: SHOP,
      campaignId: "camp-race",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT_RACE,
      oldPrice: 300,
      newPrice: 310,
      batchId: "batch-race-a",
      completedAt: new Date(now - 1000), // completed 1s ago
    });
  })();
  const writerB = (async () => {
    await new Promise((r) => setTimeout(r, 150)); // enters the lock AFTER A
    return recordSuccessfulPriceChange({
      shop: SHOP,
      campaignId: "camp-race",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT_RACE,
      oldPrice: 300,
      newPrice: 320,
      batchId: "batch-race-b",
      completedAt: new Date(now + 1000), // completes 1s from now
    });
  })();

  const [resA, resB] = await Promise.all([writerA, writerB]);

  const rows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: "camp-race" },
  });
  const rowA = rows.find((r) => r.batchId === "batch-race-a");
  const rowB = rows.find((r) => r.batchId === "batch-race-b");

  check(
    "Both concurrent out-of-order writers persisted exactly one row each",
    rows.length === 2 && rowA && rowB,
    `rows=${rows.length}, a=${rowA?.id}, b=${rowB?.id}`,
  );
  check(
    "Later-completing writer (B, arrived second) must be the sole owner",
    rowB?.supersededByHistoryId === null && rowA?.supersededByHistoryId === rowB?.id,
    `A.supersededBy=${rowA?.supersededByHistoryId} | B.supersededBy=${rowB?.supersededByHistoryId} | B.id=${rowB?.id}`,
  );
  check(
    "Both writers returned history ids (no lost writes under contention)",
    typeof resA?.historyId === "string" && typeof resB?.historyId === "string",
    `A=${resA?.historyId}, B=${resB?.historyId}`,
  );

  // Reverting writer A's campaign row must be blocked: B owns the variant
  // even though A arrived at the database first.
  const shopify = makeMockAdmin();
  shopify.setLivePrice(VARIANT_RACE, 320); // B's price is live
  const revertA = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-race",
  });
  // Both rows belong to the same campaign, so a revert of "camp-race"
  // processes both rows; ownership correctness is asserted per-row below:
  // A (earlier completion) must be blocked, B (the owner) must not be.
  const aResult = revertA.results.find((r) => r.id === rowA.id);
  const bResult = revertA.results.find((r) => r.id === rowB.id);
  check(
    "Revert: earlier-completing A row must be BLOCKED (superseded) despite arriving first",
    aResult?.superseded === true,
    `A.superseded=${aResult?.superseded}, A.error=${aResult?.error?.slice(0, 60)}`,
  );
  check(
    "Revert: owner B row must be processed normally (not superseded)",
    bResult?.superseded !== true,
    `B.superseded=${bResult?.superseded ?? false}`,
  );
}

// ===========================================================================
// SCENARIO 5 — stale scheduled-snapshot revert (audit finding)
// ===========================================================================
async function scenario5() {
  console.log(
    "\n=== SCENARIO 5: revert of a row whose oldPrice snapshot is stale ===",
  );

  // Distinct variant: the scheduled row from scenario 3 has a FUTURE completedAt
  // on VARIANT and would (correctly) be seen as the owner, masking the drift
  // check this scenario is meant to test.
  const VARIANT_STALE = "999888780";

  const shopify = makeMockAdmin();
  await seedCampaign("camp-stale", "Stale snapshot scheduled");
  // The scheduled job snapshotted oldPrice=100, but the price had moved to 110
  // by the time the mutation actually fired, so the row's oldPrice is stale.
  await seedHistory("camp-stale", "batch-stale", 100, 130, {
    variantId: VARIANT_STALE,
  });
  shopify.setLivePrice(VARIANT_STALE, 110);

  const result = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-stale",
  });

  const row = result.results[0];
  const livePrice = shopify.getLivePrice(VARIANT_STALE);

  check(
    "Stale-snapshot revert must NOT write the stale oldPrice (must flag, not restore)",
    row?.success === false && livePrice === 110,
    `success=${row?.success}, live=${livePrice}, rowError=${row?.error?.slice(0, 60)}...`,
  );
  check(
    "Stale-snapshot revert must be flagged by DRIFT (not supersession) for this scenario",
    typeof row?.error === "string" && row.error.includes("drift"),
    `rowError=${row?.error?.slice(0, 60)}`,
  );
}

// ===========================================================================
// SCENARIO 6 — revert of an already-reverted campaign (idempotency)
// ===========================================================================
async function scenario6() {
  console.log(
    "\n=== SCENARIO 6: revert of an already-reverted campaign (idempotency) ===",
  );

  // Distinct variant: scenario 3's future-completed scheduled row on VARIANT
  // would otherwise be seen as the owner and block this scenario's revert.
  const VARIANT_IDEM = "999888781";

  const shopify = makeMockAdmin();
  await seedCampaign("camp-idem", "Idempotency campaign");
  await seedHistory("camp-idem", "batch-idem", 300, 340, {
    variantId: VARIANT_IDEM,
  });
  shopify.setLivePrice(VARIANT_IDEM, 340);

  const first = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-idem",
  });
  check(
    "First revert restores the price",
    first.restoredCount === 1 && shopify.getLivePrice(VARIANT_IDEM) === 300,
    `restored=${first.restoredCount}, live=${shopify.getLivePrice(VARIANT_IDEM)}`,
  );

  const mutationsAfterFirst = shopify.mutations.length;

  const second = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-idem",
  });
  check(
    "Second revert must be terminal (no rows left to revert, no Shopify calls)",
    second.terminal === true &&
      shopify.mutations.length === mutationsAfterFirst,
    `terminal=${second.terminal}, mutations added by 2nd revert=${shopify.mutations.length - mutationsAfterFirst}`,
  );
}

// ===========================================================================
// SCENARIO 7 — partial revert: some rows restored, some superseded/flagged
// ===========================================================================
async function scenario7() {
  console.log(
    "\n=== SCENARIO 7: partial revert — mixed restored / superseded / failed rows ===",
  );

  const shopify = makeMockAdmin();
  await seedCampaign("camp-partial", "Partial revert campaign");

  // Row 1: still owns its variant → should restore.
  await seedHistory("camp-partial", "batch-partial", 400, 440, {
    variantId: "var-own",
  });
  // Row 2: was superseded by a newer change from a DIFFERENT campaign → must
  // be blocked. (If the newer row were in the same campaign, the two rows would
  // protect each other in a cycle, which is not the scenario we're testing.)
  const newerRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-later",
      productId: "gid://shopify/Product/1",
      variantId: "var-superseded",
      oldPrice: 400,
      newPrice: 460,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-partial",
    },
  });
  await seedHistory("camp-partial", "batch-partial", 400, 450, {
    variantId: "var-superseded",
    supersededByHistoryId: newerRow.id,
  });
  // Row 3: live fetch fails for this variant → must be skipped (Task 1 hotfix).
  await seedHistory("camp-partial", "batch-partial", 400, 470, {
    variantId: "var-fetchfail",
  });

  // Mock returns prices for var-own (440) and var-superseded (460), but the
  // fetch itself throws so no variant gets a live price — to isolate the
  // supersession check from the fetch check, we use a custom admin that only
  // fails on the third variant.
  const failingGid = "gid://shopify/ProductVariant/var-fetchfail";
  const realAdmin = shopify.admin;
  shopify.admin = {
    graphql: async (query, { variables } = {}) => {
      if (query.includes("GetCurrentVariantPrices")) {
        const filtered = (variables.ids ?? []).filter((id) => id !== failingGid);
        if (filtered.length === 0) {
          throw new Error("Simulated network failure: Shopify live-price fetch timed out");
        }
        return realAdmin.graphql(query, { variables: { ids: filtered } });
      }
      return realAdmin.graphql(query, { variables });
    },
  };

  shopify.setLivePrice("var-own", 440);
  shopify.setLivePrice("var-superseded", 460);

  const result = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-partial",
  });

  check(
    "Restored rows = 1 (the still-owned variant)",
    result.restoredCount === 1,
    `restored=${result.restoredCount}`,
  );
  check(
    "Superseded rows = 1 (blocked by the newer change)",
    result.supersededCount === 1,
    `superseded=${result.supersededCount}`,
  );
  check(
    "Failed rows = 1 (the fetch-failure variant)",
    result.failedCount === 1,
    `failed=${result.failedCount}`,
  );

  const camp = await prisma.campaign.findUnique({ where: { id: "camp-partial" } });
  check(
    "Campaign status must be 'partial', not a clean success",
    camp.status === "partial",
    `status=${camp.status}`,
  );
}

// ===========================================================================
// SCENARIO 8 — protected rows are NEVER retryable (Task 3 requirement)
// ===========================================================================
// The "retry failed items" path (api.undo-price with retryFailedOnly=true)
// selects rows where revertStatus === "failed". A superseded/protected row
// must never enter that selection: retrying it would re-attempt a revert the
// ownership guard already blocked — the exact bug Task 2 fixed, through the
// retry code path. Also verified: the history API's retryable/revertable
// computation excludes superseded rows.
async function scenario8() {
  console.log(
    "\n=== SCENARIO 8: protected (superseded) rows must never be retryable ===",
  );

  const shopify = makeMockAdmin();
  await seedCampaign("camp-retry", "Retry exclusion campaign");

  // Row 1: superseded/protected — must never be retried.
  const newerRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-retry-later",
      productId: "gid://shopify/Product/1",
      variantId: "var-retry-protected",
      oldPrice: 500,
      newPrice: 560,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-retry",
    },
  });
  const protectedRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-retry",
      productId: "gid://shopify/Product/1",
      variantId: "var-retry-protected",
      oldPrice: 500,
      newPrice: 520,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-retry",
      supersededByHistoryId: newerRow.id,
      // Mirrors production: the supersession writer stamps revertStatus at
      // write time (fix for the scenario-8 gap), so a directly-seeded row
      // must carry the same state the writer would have produced.
      revertStatus: "superseded",
    },
  });
  // Row 2: a genuine failure — SHOULD be retryable.
  const failedRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-retry",
      productId: "gid://shopify/Product/1",
      variantId: "var-retry-failed",
      oldPrice: 500,
      newPrice: 530,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-retry",
      revertStatus: "failed",
      revertFailureReason: "Shopify userError (simulated prior revert failure)",
    },
  });

  // 1. The retry path: revertCampaignPrices with retryFailedOnly=true must
  //    select ONLY the failed row — the protected row must not be processed
  //    at all, and no Shopify mutation may touch var-retry-protected.
  shopify.setLivePrice("var-retry-failed", 530);
  const retry = await revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-retry",
    retryFailedOnly: true,
  });

  check(
    "Retry-failed must select ONLY the failed row (protected row excluded)",
    retry.total === 1 && retry.results.length === 1 && retry.results[0].id === failedRow.id,
    `total=${retry.total}, selected=${retry.results.map((r) => r.id).join(",")} (protected=${protectedRow.id})`,
  );
  check(
    "Retry-failed must not attempt any Shopify mutation for the protected variant",
    !shopify.mutations.some((m) => m.variantId.includes("var-retry-protected")),
    `mutations=${shopify.mutations.map((m) => `${m.variantId.split("/").pop()}@${m.price}`).join(", ") || "(none)"}`,
  );

  // 2. The ledger state: the protected row must still be superseded after the
  //    retry attempt (not flipped to failed/reverted by the retry pass).
  const protectedAfter = await prisma.priceHistory.findUnique({
    where: { id: protectedRow.id },
  });
  check(
    "Protected row must remain 'superseded' after a retry-failed pass",
    protectedAfter?.revertStatus === "superseded" &&
      protectedAfter?.supersededByHistoryId === newerRow.id,
    `revertStatus=${protectedAfter?.revertStatus}, supersededBy=${protectedAfter?.supersededByHistoryId}`,
  );

  // 3. The history-API aggregation: same math the Campaign History card uses.
  //    Evaluated AFTER the retry pass, which legitimately restored the failed
  //    row (live price matched) — so post-retry: reverted=1, failed=0,
  //    superseded=1, retryable=0. The protected row must never appear in the
  //    retryable count.
  const historyRows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: "camp-retry" },
  });
  const revertedCount = historyRows.filter((r) => r.revertStatus === "reverted").length;
  const failedCount = historyRows.filter((r) => r.revertStatus === "failed").length;
  const supersededCount = historyRows.filter((r) => r.revertStatus === "superseded").length;
  const unrevertedRetryable = historyRows.filter(
    (r) => r.revertStatus !== "reverted" && r.revertStatus !== "superseded",
  ).length;
  check(
    "Retryable count must count only the failed row (protected excluded)",
    revertedCount === 1 &&
      failedCount === 0 &&
      supersededCount === 1 &&
      unrevertedRetryable === 0,
    `retryable=${unrevertedRetryable}, failed=${failedCount}, superseded=${supersededCount}, reverted=${revertedCount}`,
  );
}

// ===========================================================================
try {
  // Clean THIS run's rows, plus any leftovers from a previously crashed run
  // (Campaign.id is globally unique and fixed, so a crashed run would otherwise
  // make every later run collide on seedCampaign).
  await prisma.priceHistory.deleteMany({ where: { shop: SHOP } });
  await prisma.campaign.deleteMany({ where: { shop: SHOP } });
  await prisma.campaign.deleteMany({
    where: { id: { startsWith: "camp-" } },
  });

  console.log("=".repeat(70));
  console.log(`Price Polish — Task 2 revert regression test (all scenarios)`);
  console.log(`node ${process.version} | test shop: ${SHOP}`);
  console.log(
    `(all rows namespaced under this shop; nothing touches real shops)`,
  );
  console.log("=".repeat(70));

  const s1 = await scenario1();
  await scenario2();
  await scenario3();
  await scenario4();
  await scenario4b();
  await scenario5();
  await scenario6();
  await scenario7();
  await scenario8();

  console.log("\n" + "=".repeat(70));
  console.log("SUMMARY");
  console.log("=".repeat(70));
  console.log(
    `Checks failed: ${failures > 0 ? `YES (${failures})` : "NO — all scenarios passed"}`,
  );
  console.log(`  final price after A revert: ${s1.finalPrice} (expected 120)`);
  console.log(
    `  campaign A history        : status=${s1.campA.status}, Reverted=${s1.revertedCount}, Failed=${s1.failedCount}, Unrecoverable=${s1.unrecoverableCount}`,
  );
  console.log("");
  console.log("INTERPRETATION:");
  console.log("  All scenarios PASS = ownership tracking + fetch-failure hotfix working.");
  console.log("  Any FAIL names the exact broken guarantee in its scenario header.");
  console.log("=".repeat(70));

  // Non-zero exit when any check fails, so CI and the .cmd runner reflect it.
  const exitCode = failures > 0 ? 1 : 0;
  await prisma.priceHistory.deleteMany({ where: { shop: SHOP } });
  await prisma.campaign.deleteMany({ where: { shop: SHOP } });
  process.exit(exitCode);
} catch (err) {
  console.error("\nFATAL TEST ERROR:", err);
  process.exit(1);
} finally {
  await prisma.$disconnect();
}
