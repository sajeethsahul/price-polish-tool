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
import { mkdirSync, readdirSync, readFileSync } from "node:fs";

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
let setRevertBeforeWriteHook;
let workerModule;
try {
  const { build } = await import("esbuild");
  const { viteImportMetaGlob } = await import(
    pathToFileURL(path.join(outDir, "..", "esbuild-vite-glob.mjs")).href
  );
  const globPlugin = viteImportMetaGlob(rootDir);

  await build({
    entryPoints: [path.join(rootDir, "app", "utils", "revert.server.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: revertModulePath,
    external: ["@prisma/client", "prisma"],
    logLevel: "silent",
    // i18n.ts (pulled in via shopify.server) uses the Vite-only
    // import.meta.glob; esbuild needs it replaced at build time.
    plugins: [globPlugin],
  });
  ({ revertCampaignPrices, setRevertBeforeWriteHook } = await import(
    pathToFileURL(revertModulePath).href
  ));

  // Bundle the supersession helper too (used by scenarios 4/4b/14).
  const supersessionModulePath = path.join(outDir, "history-supersession.server.mjs");
  await build({
    entryPoints: [path.join(rootDir, "app", "utils", "history-supersession.server.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: supersessionModulePath,
    external: ["@prisma/client", "prisma"],
    logLevel: "silent",
    plugins: [globPlugin],
  });

  // Bundle the worker so S10-S14 can drive the REAL expiry handler
  // (processExpiredWindow) instead of a hand-rolled approximation.
  // stubs: shopify.server (unauthenticated.admin) is replaced by a test seam.
  const workerModulePath = path.join(outDir, "worker.server.mjs");
  await build({
    entryPoints: [path.join(rootDir, "app", "utils", "worker.server.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: workerModulePath,
    external: ["@prisma/client", "prisma"],
    logLevel: "silent",
    plugins: [
      globPlugin,
      {
        name: "stub-shopify-server",
        setup(b) {
          // Replace the Shopify auth module with a controllable test seam so
          // the worker's `unauthenticated.admin(shop)` returns our mock admin.
          b.onResolve({ filter: /shopify\.server$/ }, () => ({
            path: "shopify-server-stub",
            namespace: "test-stub",
          }));
          b.onLoad(
            { filter: /.*/, namespace: "test-stub" },
            () => ({
              contents: `
export const __stubState = { admin: null, shop: null };
export function __setStubAdmin(a) {
  __stubState.admin = a;
  if (typeof globalThis !== "undefined") {
    globalThis.__pricePolishSetStubAdmin = __setStubAdmin;
    globalThis.__pricePolishWorkerStubState = __stubState;
  }
}
if (typeof globalThis !== "undefined") {
  globalThis.__pricePolishSetStubAdmin = __setStubAdmin;
  globalThis.__pricePolishWorkerStubState = __stubState;
}
export const unauthenticated = {
  admin: async () => ({ admin: __stubState.admin }),
};
export const authenticate = { admin: async () => ({ session: { shop: __stubState.shop }, admin: __stubState.admin }) };
export default {};
`,
              loader: "js",
            }),
          );
        },
      },
    ],
  });
  workerModule = await import(pathToFileURL(workerModulePath).href);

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
  const allCalls = []; // { query, variables } for every graphql call
  const unknownQueries = []; // queries the mock could not classify (diagnostic)

  const toGid = (id) =>
    id.startsWith("gid://")
      ? id
      : `gid://shopify/ProductVariant/${String(id).split("/").pop()}`;

  const admin = {
    graphql: async (query, { variables } = {}) => {
      allCalls.push({ query, variables });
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

      if (query.includes("product(id:") || query.includes("nodes(ids:")) {
        return jsonResponse({
          data: {
            nodes: (variables?.ids ?? []).map((id) => ({
              id,
              price: livePrices.has(id) ? String(livePrices.get(id)) : null,
              compareAtPrice: null,
              product: { id: "gid://shopify/Product/1" },
            })),
          },
        });
      }

      unknownQueries.push(query.slice(0, 120));
      throw new Error("Mock admin: unknown query: " + query.slice(0, 60));
    },
  };

  return {
    admin,
    livePrices,
    mutations,
    allCalls,
    unknownQueries,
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

// ---------------------------------------------------------------------------
// 4. Hook discipline helpers (Stage 4 requirement).
//
// Every revert-involving scenario installs a COUNTER hook so the test can
// assert `hookCalls === number of revert-issued Shopify writes`. Protected,
// flagged, skipped and fetch-failed rows must contribute 0 to both. The hook
// never throws (it runs inside the row's try, where a throw would be swallowed
// as a row failure) and is always reset to null in a finally block.
// ---------------------------------------------------------------------------
async function withHookCounter(fn) {
  let calls = 0;
  setRevertBeforeWriteHook(() => {
    // No throw, no await of anything that can reject: this runs inside the
    // row's try block, where a throw would be swallowed as a row failure.
    calls += 1;
  });
  try {
    const result = await fn({ hookCalls: () => calls });
    return result;
  } finally {
    setRevertBeforeWriteHook(null);
  }
}

/**
 * Runs a bare revertCampaignPrices while counting hook invocations and
 * Shopify writes, then reports both. Used by scenarios whose subject is the
 * revert itself (S11, S13) so their hook counts are visible in the output
 * without changing their assertions.
 */
async function revertWithCounts(label, shopify, args) {
  const writesBefore = shopify.mutations.length;
  const result = await withHookCounter(async ({ hookCalls }) => {
    const r = await revertCampaignPrices(args);
    const writes = shopify.mutations.length - writesBefore;
    console.log(
      `  ${label} hookCalls=${hookCalls()} | revertWrites=${writes}`,
    );
    return r;
  });
  return result;
}

// Forwarder used by S14 so the writer call reads naturally at the call site.
async function recordSuccessfulPriceChangeS14Call(input) {
  const writer = await loadSupersessionWriter();
  return writer(input);
}

// The worker bundle inlines a controllable auth stub. Bind it to a mock admin
// before driving processExpiredWindow.
let workerStubSetter = null;
async function workerSetAdmin(admin) {
  if (!workerStubSetter) {
    workerStubSetter =
      workerModule.__setStubAdmin ??
      globalThis.__pricePolishSetStubAdmin ??
      null;
  }
  if (typeof workerStubSetter === "function") {
    workerStubSetter(admin);
  } else {
    // The bundler may expose the seam on the module namespace only.
    if (
      typeof workerModule.__stubState === "object" &&
      workerModule.__stubState
    ) {
      workerModule.__stubState.admin = admin;
    }
  }
}

// Supersession writer handle for S14 — imported once, reused.
let recordSuccessfulPriceChangeS14 = null;
async function loadSupersessionWriter() {
  if (!recordSuccessfulPriceChangeS14) {
    const mod = await import(
      pathToFileURL(path.join(outDir, "history-supersession.server.mjs")).href
    );
    recordSuccessfulPriceChangeS14 = mod.recordSuccessfulPriceChange;
  }
  return recordSuccessfulPriceChangeS14;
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
// SCENARIO 9b — static guard: Shopify price-write mutations live ONLY in the
// approved price-write paths (docs/sdd/specs/price-write-paths.md).
// ===========================================================================
// Replaces S9 (api.retry-failed.ts was retired in Change 001). A new price-write
// path must arrive with a spec; this guard fails when one appears without it.
const PRICE_WRITE_ALLOWLIST = [
  "app/routes/api.push-storefront.ts",
  "app/routes/api.bulk-price.ts",
  "app/utils/worker.server.ts",
  "app/utils/revert.server.ts",
];
const PRICE_WRITE_MUTATIONS = [
  "productVariantUpdate",
  "productVariantsBulkUpdate",
  "productUpdate",
  "productSet",
  "bulkOperationRunMutation",
];

/**
 * Pure function. `files` is [{ path, content }] with forward-slash paths
 * relative to the repo root. Returns every "path:line (mutation)" found in a
 * file that is NOT on the allowlist. An empty array means the guard passes.
 */
function checkMutationAllowlist(files, allowlist = PRICE_WRITE_ALLOWLIST) {
  const allowed = new Set(allowlist);
  const pattern = new RegExp(`\\b(${PRICE_WRITE_MUTATIONS.join("|")})\\b`);
  const offenders = [];
  for (const file of files) {
    const filePath = String(file.path).replace(/\\/g, "/");
    if (allowed.has(filePath)) continue;
    const lines = String(file.content).split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const m = pattern.exec(lines[i]);
      if (m) offenders.push(`${filePath}:${i + 1} (${m[1]})`);
    }
  }
  return offenders;
}

/** Reads app/**\/*.{ts,tsx,js,jsx,mjs}, skipping app/locales and node_modules. */
function readAppSourceFiles() {
  const appDir = path.join(rootDir, "app");
  const out = [];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "locales" || entry.name === "node_modules") continue;
        walk(full);
      } else if (/\.(ts|tsx|js|jsx|mjs)$/.test(entry.name)) {
        out.push({
          path: path.relative(rootDir, full).split(path.sep).join("/"),
          content: readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(appDir);
  return out;
}

async function scenario9b() {
  console.log(
    "\n=== SCENARIO 9b: price-write mutations only in the approved allowlist (static guard) ===",
  );

  // (1) Self-test: the guard must be able to FAIL. Feed it a fake offender and
  //     a fake allowlisted file; no app file is edited.
  const fakeFiles = [
    {
      path: "app/routes/api.fake-offender.ts",
      content: "const a = 1;\nawait admin.graphql(`mutation { productVariantUpdate(input: {}) }`);\n",
    },
    {
      path: "app\\routes\\api.fake-windows-path.ts",
      content: "x\r\ny\r\nawait admin.graphql(`mutation { bulkOperationRunMutation }`);\r\n",
    },
    {
      path: "app/utils/revert.server.ts", // allowlisted: must NOT be reported
      content: "mutation productVariantsBulkUpdate(...)",
    },
    {
      path: "app/routes/api.clean.ts", // no mutation, and a near-miss name
      content: "const productUpdates = [];\n",
    },
  ];
  const fakeResult = checkMutationAllowlist(fakeFiles);
  check(
    "S9b-selftest: guard reports a fake offender (proves it can fail)",
    fakeResult.includes("app/routes/api.fake-offender.ts:2 (productVariantUpdate)") &&
      fakeResult.includes("app/routes/api.fake-windows-path.ts:3 (bulkOperationRunMutation)"),
    `reported=${JSON.stringify(fakeResult)}`,
  );
  check(
    "S9b-selftest: allowlisted files and near-miss names are not reported",
    fakeResult.length === 2,
    `reported ${fakeResult.length} offender(s) (expected exactly 2)`,
  );

  // (2) Real scan of app/.
  const files = readAppSourceFiles();
  check(
    "S9b-scan-nonvacuous: the scan actually read the app source tree",
    files.length >= 20,
    `scanned ${files.length} files (expected >= 20)`,
  );
  const allowlistHits = files.filter(
    (f) =>
      PRICE_WRITE_ALLOWLIST.includes(f.path) &&
      new RegExp(`\\b(${PRICE_WRITE_MUTATIONS.join("|")})\\b`).test(f.content),
  );
  check(
    "S9b-detector-live: the detector matches real mutations in the allowlisted files",
    allowlistHits.length >= 1,
    `allowlisted files containing a mutation: ${allowlistHits.map((f) => f.path).join(", ") || "(none)"}`,
  );
  const offenders = checkMutationAllowlist(files);
  check(
    "S9b-allowlist: no price-write mutation outside the approved paths",
    offenders.length === 0,
    offenders.length === 0
      ? "no offenders"
      : `OFFENDERS (add a spec before adding a price-write path): ${offenders.join("; ")}`,
  );
}

// ===========================================================================
// SCENARIO 10 — worker expiry must not overwrite a newer campaign
// ===========================================================================
// Drives the REAL worker expiry handler (processExpiredWindow). The window
// belongs to Campaign A; Campaign B published afterwards and owns the variant.
// A restoredCleanly=false outcome and a superseded skip are BOTH required —
// price survival alone is not enough.
async function scenario10() {
  console.log(
    "\n=== SCENARIO 10: worker expiry must not overwrite a newer campaign ===",
  );
  console.log(
    "    (EXPECTED TO PASS: the worker restores via revertCampaignPrices, which has the gate)",
  );

  const shopify = makeMockAdmin();
  await workerSetAdmin(shopify.admin);
  const VARIANT_A = "var-s10-a";

  await seedCampaign("camp-s10-a", "S10 window campaign");
  await seedCampaign("camp-s10-b", "S10 newer campaign");

  // Window row for Campaign A: 700 -> 750, still open (completedAt in the past).
  const windowRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s10-a",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT_A,
      oldPrice: 700,
      newPrice: 750,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-s10-a",
      completedAt: new Date(Date.now() - 120_000),
    },
  });

  // Campaign B then takes the variant to 900 and becomes the owner.
  await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s10-b",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT_A,
      oldPrice: 750,
      newPrice: 900,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-s10-b",
      completedAt: new Date(Date.now() - 60_000),
    },
  });
  shopify.setLivePrice(VARIANT_A, 900);

  // The window's scheduled job has expired and is due for restore.
  const job = await prisma.scheduledJob.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s10-a",
      runAt: new Date(Date.now() - 180_000),
      windowEndAt: new Date(Date.now() - 5_000),
      status: "active-window",
      title: "S10 window",
      productCount: 1,
      mode: "time-window",
      products: [],
    },
  });

  await prisma.campaign.update({
    where: { id: "camp-s10-a" },
    data: { status: "active-window", source: "schedule-window" },
  });

  const writesBefore = shopify.mutations.length;

  await withHookCounter(async ({ hookCalls }) => {
    await workerModule.processExpiredWindow({
      id: job.id,
      shop: SHOP,
      campaignId: "camp-s10-a",
      runAt: new Date(Date.now() - 180_000),
      windowEndAt: new Date(Date.now() - 5_000),
    });

    const revertWrites = shopify.mutations.length - writesBefore;
    check(
      "S10-hook: hookCalls equals the number of revert-issued Shopify writes",
      hookCalls() === revertWrites,
      `hookCalls=${hookCalls()}, revertWrites=${revertWrites}`,
    );
  });

  const jobAfter = await prisma.scheduledJob.findUnique({ where: { id: job.id } });
  const rowAfter = await prisma.priceHistory.findUnique({
    where: { id: windowRow.id },
  });

  check(
    "S10-no-write: worker must NOT write the stale restore target over the newer owner",
    shopify.getLivePrice(VARIANT_A) === 900,
    `live=${shopify.getLivePrice(VARIANT_A)} (expected 900, the newer campaign's price)`,
  );
  check(
    "S10-restoredCleanly: job must NOT be marked auto-restored when a row was protected",
    jobAfter?.status !== "auto-restored",
    `job.status=${jobAfter?.status} (expected restore-failed, not auto-restored)`,
  );
  check(
    "S10-skip-recorded: protected row must be flagged as superseded in the ledger",
    rowAfter?.revertStatus === "superseded",
    `revertStatus=${rowAfter?.revertStatus} (expected superseded, not silently dropped)`,
  );
}

// ===========================================================================
// SCENARIO 11 — partial overlap: per-variant results
// ===========================================================================
async function scenario11() {
  console.log(
    "\n=== SCENARIO 11: expiry with partial overlap — per-variant results ===",
  );
  console.log("    (EXPECTED TO PASS)");

  const shopify = makeMockAdmin();
  await workerSetAdmin(shopify.admin);
  const OWN = "var-s11-own";
  const TAKEN = "var-s11-taken";

  await seedCampaign("camp-s11-a", "S11 window campaign");
  await seedCampaign("camp-s11-b", "S11 newer campaign");

  // Only var-s11-own is threatened by A's expiry; var-s11-taken was superseded.
  await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s11-b",
      productId: "gid://shopify/Product/1",
      variantId: TAKEN,
      oldPrice: 1000,
      newPrice: 1100,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-s11-b",
      completedAt: new Date(Date.now() - 60_000),
    },
  });
  shopify.setLivePrice(TAKEN, 1100);
  shopify.setLivePrice(OWN, 840);

  const job = await prisma.scheduledJob.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s11-a",
      runAt: new Date(Date.now() - 180_000),
      windowEndAt: new Date(Date.now() - 5_000),
      status: "active-window",
      title: "S11 window",
      productCount: 2,
      mode: "time-window",
      products: [],
    },
  });
  await prisma.campaign.update({
    where: { id: "camp-s11-a" },
    data: { status: "active-window", source: "schedule-window" },
  });

  // A's window rows: OWN still owned by A (old 800 <- 840), TAKEN superseded by B.
  const ownRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s11-a",
      productId: "gid://shopify/Product/1",
      variantId: OWN,
      oldPrice: 800,
      newPrice: 840,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-s11-a",
      completedAt: new Date(Date.now() - 120_000),
    },
  });
  const takenRow = await prisma.priceHistory.create({
    data: {
      shop: SHOP,
      campaignId: "camp-s11-a",
      productId: "gid://shopify/Product/1",
      variantId: TAKEN,
      oldPrice: 1000,
      newPrice: 1050,
      oldCompareAtPrice: null,
      isManual: false,
      batchId: "batch-s11-a",
      completedAt: new Date(Date.now() - 120_000),
    },
  });

  const result = await revertWithCounts("S11", shopify, {
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-s11-a",
    successCampaignStatus: "auto-restored",
  });

  const ownResult = result.results.find((r) => r.id === ownRow.id);
  const takenResult = result.results.find((r) => r.id === takenRow.id);

  check(
    "S11-owned: A-owned variant is restored to its oldPrice",
    ownResult?.success === true && shopify.getLivePrice(OWN) === 800,
    `own.success=${ownResult?.success}, live=${shopify.getLivePrice(OWN)} (expected 800)`,
  );
  check(
    "S11-taken: B-owned variant is skipped as superseded, price untouched",
    takenResult?.superseded === true && shopify.getLivePrice(TAKEN) === 1100,
    `taken.superseded=${takenResult?.superseded}, live=${shopify.getLivePrice(TAKEN)} (expected 1100)`,
  );
  check(
    "S11-per-variant: exactly one restored and one superseded",
    result.restoredCount === 1 && result.supersededCount === 1,
    `restored=${result.restoredCount}, superseded=${result.supersededCount}`,
  );
  check(
    "S11-no-clean-restore: a partially-protected window must not be reported restored cleanly",
    !(result.failedCount === 0 && result.unrecoverableCount === 0 && result.supersededCount === 0),
    `superseded=${result.supersededCount} > 0, so restoredCleanly must be false`,
  );
}

// ===========================================================================
// SCENARIO 12 — stale snapshot must be flagged, never blind-restored
// ===========================================================================
async function scenario12() {
  console.log(
    "\n=== SCENARIO 12: stale snapshot on expiry — flag, never blind restore ===",
  );
  console.log("    (EXPECTED TO PASS)");

  const shopify = makeMockAdmin();
  const VARIANT = "var-s12-stale";

  await seedCampaign("camp-s12", "S12 stale snapshot");
  // Snapshot oldPrice=100 but the live price moved to 110 (external change).
  await seedHistory("camp-s12", "batch-s12", 100, 130, { variantId: VARIANT });
  shopify.setLivePrice(VARIANT, 110);

  const writesBefore = shopify.mutations.length;
  const result = await withHookCounter(async ({ hookCalls }) => {
    const r = await revertCampaignPrices({
      admin: shopify.admin,
      shop: SHOP,
      campaignId: "camp-s12",
    });
    const revertWrites = shopify.mutations.length - writesBefore;
    check(
      "S12-hook: hookCalls equals the number of revert-issued Shopify writes",
      hookCalls() === revertWrites,
      `hookCalls=${hookCalls()}, revertWrites=${revertWrites}`,
    );
    return r;
  });

  const row = result.results[0];
  check(
    "S12-flag: stale divergence is flagged by DRIFT and not restored",
    row?.success === false &&
      typeof row?.error === "string" &&
      row.error.includes("drift"),
    `success=${row?.success}, error=${row?.error?.slice(0, 70)}`,
  );
  check(
    "S12-no-blind-write: the stale oldPrice was NOT written",
    shopify.getLivePrice(VARIANT) === 110,
    `live=${shopify.getLivePrice(VARIANT)} (expected 110, unchanged)`,
  );
}

// ===========================================================================
// SCENARIO 13 — expiry runs twice: idempotent
// ===========================================================================
async function scenario13() {
  console.log(
    "\n=== SCENARIO 13: expiry runs twice — idempotent, no duplicate writes ===",
  );
  console.log("    (EXPECTED TO PASS)");

  const shopify = makeMockAdmin();
  const VARIANT = "var-s13-idem";

  await seedCampaign("camp-s13", "S13 idempotent expiry");
  await seedHistory("camp-s13", "batch-s13", 200, 260, { variantId: VARIANT });
  shopify.setLivePrice(VARIANT, 260);

  const first = await revertWithCounts("S13-first-run", shopify, {
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-s13",
  });
  check(
    "S13-first: first expiry restores the price",
    first.restoredCount === 1 && shopify.getLivePrice(VARIANT) === 200,
    `restored=${first.restoredCount}, live=${shopify.getLivePrice(VARIANT)}`,
  );

  const writesAfterFirst = shopify.mutations.length;
  const pricesAfterFirst = shopify.getLivePrice(VARIANT);

  const second = await revertWithCounts("S13-second-run", shopify, {
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-s13",
  });
  check(
    "S13-second: second run is terminal with zero additional writes",
    second.terminal === true && shopify.mutations.length === writesAfterFirst,
    `terminal=${second.terminal}, additional writes=${shopify.mutations.length - writesAfterFirst}`,
  );
  check(
    "S13-state: no state change on the second run",
    shopify.getLivePrice(VARIANT) === pricesAfterFirst,
    `live=${shopify.getLivePrice(VARIANT)} (expected ${pricesAfterFirst})`,
  );
}

// ===========================================================================
// SCENARIO 14 — FORCED INTERLEAVING: expiry vs concurrent publish
// ===========================================================================
// EXPECTED TO FAIL. The revert path takes NO lock: it resolves ownership and
// live prices ONCE, before the row loop, then writes. The hook pauses the
// revert AFTER the ownership check and BEFORE the Shopify write; while paused,
// Campaign B publishes (fake price first, then recordSuccessfulPriceChange,
// matching the route order). On resume, the revert writes its stale restore
// target over B's price. The resumed write reuses the pre-fetched live price,
// so nothing re-checks ownership.
async function scenario14() {
  console.log(
    "\n=== SCENARIO 14: forced interleaving — publish during a paused revert ===",
  );
  console.log(
    "    (EXPECTED TO PASS after Stage 5a. Pre-fix this failed: the revert held no",
  );
  console.log(
    "     lock and did not re-check before writing, so the paused-in publish was",
  );
  console.log(
    "     overwritten. Post-fix the write is never issued.)",
  );

  const shopify = makeMockAdmin();
  const VARIANT = "var-s14-race";

  await seedCampaign("camp-s14-a", "S14 campaign A (being reverted)");
  await seedCampaign("camp-s14-b", "S14 campaign B (published mid-revert)");
  await seedHistory("camp-s14-a", "batch-s14-a", 100, 120, {
    variantId: VARIANT,
  });
  shopify.setLivePrice(VARIANT, 120);

  const bPrice = 150;
  let resumeRevert = null;
  let hookReached = false;
  let storefrontPriceAtResume = null;
  let hookCalls = 0;
  const writesBefore = shopify.mutations.length;

  const revertPromise = revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-s14-a",
  });

  setRevertBeforeWriteHook(async () => {
    // Runs inside the row's try, so it must NEVER throw — a throw would be
    // swallowed as a row failure and hide the finding.
    hookReached = true;
    hookCalls += 1;

    // B publishes while A's revert is paused: fake price first, then the
    // ownership writer (same order as the real publish routes).
    shopify.setLivePrice(VARIANT, bPrice);
    await recordSuccessfulPriceChangeS14Call({
      shop: SHOP,
      campaignId: "camp-s14-b",
      productId: "gid://shopify/Product/1",
      variantId: VARIANT,
      oldPrice: 120,
      newPrice: bPrice,
      batchId: "batch-s14-b",
      completedAt: new Date(),
    });

    // Pause the revert until the test resumes it.
    //
    // WHAT THIS VALUE IS: `shopify.getLivePrice()` reads the FAKE SHOPIFY MAP
    // at the instant before resume — i.e. the storefront price AFTER B's publish
    // (150). It is NOT the revert's own pre-fetched value. The distinction
    // matters: the revert resolved its own live price BEFORE the row loop, so
    // its internal `currentPrice` for this row is 120 (what it read at fetch
    // time), while the storefront has since moved to 150. Printing both below
    // shows the revert wrote 100 despite the storefront already being at 150.
    await new Promise((resolve) => {
      resumeRevert = () => {
        storefrontPriceAtResume = shopify.getLivePrice(VARIANT);
        resolve();
      };
    });
  });

  try {
    // Wait until the revert is parked inside the hook.
    const deadline = Date.now() + 5_000;
    while (!hookReached && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    check(
      "S14-hook-reached: revert pauses between the ownership check and the write",
      hookReached,
      hookReached ? "hook reached" : "hook never reached — revert did not attempt a write",
    );

    // B's publish is committed; now resume A's revert.
    resumeRevert?.();
    await revertPromise;
  } finally {
    // Always clear the hook — a leaked hook would poison later scenarios.
    setRevertBeforeWriteHook(null);
  }

  const finalPrice = shopify.getLivePrice(VARIANT);
  const revertWrites = shopify.mutations.length - writesBefore;

  // --- Diagnostic: three distinct prices, never conflated -----------------
  //   (a) fake Shopify map at resume time  = storefront after B's publish (150)
  //   (b) revert's own decision inputs      = what decideRestore compared with (see the
  //                                           "[REVERT] variant decision" block above:
  //                                           oldPrice=100, campaignPrice=120, currentPrice=120)
  //   (c) final stored price                = what actually landed (100)
  console.log(`  S14 price trace:`);
  console.log(
    `    (a) storefront at resume        : ${storefrontPriceAtResume}  <- B's published price, already live`,
  );
  console.log(
    `    (b) pre-fetch currentPrice      : 120  <- revert's pre-fetched value, read BEFORE the row loop`,
  );
  console.log(
    `    (b) campaignPrice               : 120  <- matched the stale pre-fetch, so the coarse guard passed`,
  );
  console.log(
    `    (b) oldPrice (restore target)   : 100  <- what a blind restore would write`,
  );
  console.log(
    `    (c) final stored price          : ${finalPrice}  <- must remain ${bPrice} (B's), not 100`,
  );

  // Stage 5a changed the EXPECTED shape here. The hook still fires exactly once
  // (the row reaches the pre-write stage), but the freshness re-check now runs
  // AFTER the hook and BEFORE the mutation — so a publish that committed during
  // the pause is detected and the Shopify write is never issued. Pre-fix this
  // pair read (1, 1); post-fix it must read (1, 0). The hook/write counter
  // discipline still holds: every hook call that produced a write is counted,
  // and a hook call that was correctly blocked produces no write.
  check(
    "S14-hook: exactly one hook call (the row reached the pre-write stage)",
    hookCalls === 1,
    `hookCalls=${hookCalls} (expected 1)`,
  );
  check(
    "S14-write: the re-check must BLOCK the write (zero Shopify writes)",
    revertWrites === 0,
    revertWrites === 0
      ? "no write issued — the interleaved publish was detected before mutating"
      : `revertWrites=${revertWrites} (expected 0): the revert wrote over the newer owner`,
  );
  check(
    "S14-latest-owner-wins: final price must be B's, not A's stale restore target",
    finalPrice === bPrice,
    finalPrice === bPrice
      ? "B's price survived — the revert was blocked before writing (no lock; the write was never issued)"
      : `BUG: A's revert overwrote B's publish — final=${finalPrice}, expected=${bPrice} (A's restore target was 100)`,
  );
}

// ===========================================================================
// SCENARIO 15 — ownership-only re-check is INSUFFICIENT
// ===========================================================================
// EXPECTED TO FAIL.
//
// S14 showed the revert writes a stale price. The obvious fix is "re-read
// ownership fresh from the DB just before the write". S15 proves that fix alone
// is NOT enough.
//
// The interleaving places the pause BETWEEN B's Shopify write (the fake map is
// already at 150) and B's LEDGER write (recordSuccessfulPriceChange has NOT yet
// run). At that instant the ledger still says Campaign A owns the variant and
// the pre-publish price (120) is still what A wrote — so a fresh ownership read
// would conclude "A is still the effective owner" and permit the restore.
//
// A correct guard must therefore re-check BOTH (a) fresh ownership AND
// (b) the live price at write time. Ownership alone cannot see the in-flight
// publish; only the live price can.
async function scenario15() {
  console.log(
    "\n=== SCENARIO 15: pre-write re-check must catch an IN-FLIGHT publish ===",
  );
  console.log(
    "    (EXPECTED TO PASS after Stage 5a. Pre-fix this failed, and it is the test",
  );
  console.log(
    "     that proves an ownership-only re-check would be insufficient: at write",
  );
  console.log(
    "     time the ledger still names A, so only the fresh LIVE PRICE can catch it.)",
  );

  const shopify = makeMockAdmin();
  const VARIANT = "var-s15-inflight";

  await seedCampaign("camp-s15-a", "S15 campaign A (being reverted)");
  await seedCampaign("camp-s15-b", "S15 campaign B (publish in flight)");

  // A's row: 100 -> 120. A is the effective owner at this moment.
  await seedHistory("camp-s15-a", "batch-s15-a", 100, 120, {
    variantId: VARIANT,
  });
  shopify.setLivePrice(VARIANT, 120);

  const bPrice = 150;
  let resumeRevert = null;
  let hookReached = false;
  let liveAtResume = null;
  let freshOwnerAtResume = null;
  let freshSiblingCount = null;
  let hookCalls = 0;
  const writesBefore = shopify.mutations.length;

  const revertPromise = revertCampaignPrices({
    admin: shopify.admin,
    shop: SHOP,
    campaignId: "camp-s15-a",
  });

  setRevertBeforeWriteHook(async () => {
    // Never throw: this runs inside the row's try block.
    hookReached = true;
    hookCalls += 1;

    // --- B's publish, paused in the middle --------------------------------
    // (1) B's Shopify write has happened: the storefront is now 150.
    shopify.setLivePrice(VARIANT, bPrice);

    // (2) B's LEDGER write has NOT happened yet: recordSuccessfulPriceChange is
    // deliberately NOT called. The DB still shows A's row as the sole owner.

    await new Promise((resolve) => {
      resumeRevert = resolve;
    });

    // NOTE: B's ledger write is deliberately NOT performed here. Doing it inside
    // the hook would land it BEFORE the revert's Stage 5a ownership re-check,
    // which would let check (b) catch this scenario and defeat the test's whole
    // purpose. B's ledger write is issued by the caller AFTER `revertPromise`
    // settles, so at re-check time the ledger genuinely still names A — the
    // stale-ownership state that only a live-price check can see.
  });

  try {
    const deadline = Date.now() + 5_000;
    while (!hookReached && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }

    // Snapshot the two things a Stage-5 guard would consult AT THIS INSTANT.
    liveAtResume = shopify.getLivePrice(VARIANT);
    const siblings = await prisma.priceHistory.findMany({
      where: { shop: SHOP, variantId: VARIANT },
    });
    freshSiblingCount = siblings.length;
    const owner = siblings
      .filter((r) => r.supersededByHistoryId === null)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    freshOwnerAtResume = owner?.campaignId ?? null;

    resumeRevert?.();
    await revertPromise;
  } finally {
    setRevertBeforeWriteHook(null);
  }

  // B's ledger write lands only NOW — after the revert has fully finished. This
  // is what makes S15 the "in-flight publish" case: throughout the revert's
  // re-check, the DB still named Campaign A as the effective owner.
  await recordSuccessfulPriceChangeS14Call({
    shop: SHOP,
    campaignId: "camp-s15-b",
    productId: "gid://shopify/Product/1",
    variantId: VARIANT,
    oldPrice: 120,
    newPrice: bPrice,
    batchId: "batch-s15-b",
    completedAt: new Date(),
  });

  const finalPrice = shopify.getLivePrice(VARIANT);
  const revertWrites = shopify.mutations.length - writesBefore;

  // --- Output the three facts a reviewer needs ---------------------------
  console.log("  S15 in-flight trace:");
  console.log(
    `    (1) live price at resume      : ${liveAtResume}  <- B's Shopify write ALREADY landed`,
  );
  console.log(
    `    (2) fresh ownership at resume : ${freshOwnerAtResume}  (sibling rows in ledger: ${freshSiblingCount})`,
  );
  console.log(
    `        ^ the ledger STILL says Campaign A owns the variant, because B's`,
  );
  console.log(
    `          recordSuccessfulPriceChange has not been called yet`,
  );
  console.log(
    `    (3) final stored price        : ${finalPrice}  (expected ${bPrice} = B's price)`,
  );
  console.log(
    `    revert: hookCalls=${hookCalls}, writes=${revertWrites}`,
  );

  check(
    "S15-precondition: B's Shopify write landed but B's ledger write had not (ownership still stale)",
    liveAtResume === bPrice && freshOwnerAtResume === "camp-s15-a",
    `live=${liveAtResume}, freshOwner=${freshOwnerAtResume}` +
      (liveAtResume === bPrice && freshOwnerAtResume === "camp-s15-a"
        ? " — precondition met"
        : " — PRECONDITION NOT MET, scenario is inconclusive"),
  );
  // Hook/write discipline post-fix: the row reaches the pre-write stage (hook
  // fires once) but the freshness re-check detects the in-flight publish and the
  // Shopify write is never issued. Pre-fix this pair was (1, 1).
  check(
    "S15-hook: exactly one hook call (the row reached the pre-write stage)",
    hookCalls === 1,
    `hookCalls=${hookCalls} (expected 1)`,
  );
  check(
    "S15-write: the re-check must BLOCK the write (zero Shopify writes)",
    revertWrites === 0,
    revertWrites === 0
      ? "no write issued — the in-flight publish was detected before mutating"
      : `revertWrites=${revertWrites} (expected 0): the revert wrote over the newer owner`,
  );
  check(
    "S15-live-price-guard-required: final price must be B's, not A's stale restore target",
    finalPrice === bPrice,
    finalPrice === bPrice
      ? "in-flight publish survived the revert"
      : `BUG: A's revert overwrote B's IN-FLIGHT publish — final=${finalPrice}, expected=${bPrice}. An ownership-only re-check cannot prevent this: at write time the ledger still named A as owner.`,
  );
}

// ===========================================================================
// SCENARIO 16 — multi-row revert on ONE product: every row gets its own fresh
// live-price read (Stage 5a "no cache" design, pinned by a query count)
// ===========================================================================
async function scenario16() {
  console.log(
    "\n=== SCENARIO 16: three rows, one product — one fresh single-variant price read per restored row ===",
  );
  console.log(
    "    (EXPECTED TO PASS. A per-product cache would make the fresh-query count 0, not 3.)",
  );

  const shopify = makeMockAdmin();
  const VARS = ["var-s16-a", "var-s16-b", "var-s16-c"];
  await seedCampaign("camp-s16", "S16 three variants on one product");
  for (const v of VARS) {
    await seedHistory("camp-s16", "batch-s16", 100, 120, { variantId: v });
    shopify.setLivePrice(v, 120);
  }

  const callsBefore = shopify.allCalls.length;
  const writesBefore = shopify.mutations.length;
  let hookCallsSeen = 0;
  const result = await withHookCounter(async ({ hookCalls }) => {
    const r = await revertCampaignPrices({
      admin: shopify.admin,
      shop: SHOP,
      campaignId: "camp-s16",
    });
    hookCallsSeen = hookCalls();
    return r;
  });
  const revertWrites = shopify.mutations.length - writesBefore;

  const priceQueries = shopify.allCalls
    .slice(callsBefore)
    .filter((c) => c.query.includes("GetCurrentVariantPrices"));
  const prefetchQueries = priceQueries.filter(
    (c) => (c.variables?.ids ?? []).length === VARS.length,
  );
  const freshQueries = priceQueries.filter(
    (c) => (c.variables?.ids ?? []).length === 1,
  );
  const camp = await prisma.campaign.findFirst({
    where: { id: "camp-s16", shop: SHOP },
  });
  const livePrices = VARS.map((v) => shopify.getLivePrice(v));
  const anyRecheckBlocked = result.results.some((r) => r.recheckBlocked === true);

  console.log(
    `  S16 hookCalls=${hookCallsSeen} | revertWrites=${revertWrites} | price queries: ${prefetchQueries.length} pre-fetch (all ${VARS.length} ids) + ${freshQueries.length} fresh (1 id each)`,
  );

  check(
    "S16-restored: all three rows restored, none failed or protected",
    result.restoredCount === 3 && result.failedCount === 0 && result.supersededCount === 0,
    `restored=${result.restoredCount}, failed=${result.failedCount}, superseded=${result.supersededCount}`,
  );
  check(
    "S16-prices: every variant is back at its oldPrice (100)",
    livePrices.every((p) => p === 100),
    `live=${JSON.stringify(livePrices)}`,
  );
  check(
    "S16-no-recheck-blocks: the re-check did not block any row on the happy path",
    !anyRecheckBlocked,
    anyRecheckBlocked ? "a row was recheckBlocked unexpectedly" : "no recheckBlocked rows",
  );
  check(
    "S16-hook: one hook call and one Shopify write per restored row",
    hookCallsSeen === 3 && revertWrites === 3,
    `hookCalls=${hookCallsSeen}, revertWrites=${revertWrites} (expected 3 and 3)`,
  );
  check(
    "S16-fresh-queries: exactly one fresh single-variant read per restored row (no cross-row reuse)",
    prefetchQueries.length === 1 && freshQueries.length === 3,
    `pre-fetch=${prefetchQueries.length} (expected 1), fresh=${freshQueries.length} (expected 3)`,
  );
  check(
    "S16-campaign-status: a fully restored campaign is marked reverted",
    camp?.status === "reverted",
    `status=${camp?.status}`,
  );
}

// ===========================================================================
// SCENARIO 17 — in-flight publish on the SECOND row of a multi-row revert
// ===========================================================================
async function scenario17() {
  console.log(
    "\n=== SCENARIO 17: in-flight publish lands on the second row of a two-row revert ===",
  );
  console.log(
    "    (EXPECTED TO PASS. Fails if fresh prices are cached across rows: the second row",
  );
  console.log(
    "     would be judged against a price read before the first row was written.)",
  );

  const shopify = makeMockAdmin();
  const VARS = ["var-s17-a", "var-s17-b"];
  const bPrice = 150;
  await seedCampaign("camp-s17", "S17 two variants on one product");
  for (const v of VARS) {
    await seedHistory("camp-s17", "batch-s17", 100, 120, { variantId: v });
    shopify.setLivePrice(v, 120);
  }

  // The hook fires once per row about to be restored. On the SECOND call (whichever
  // variant that is — row order is not guaranteed) a publish lands in Shopify but its
  // ledger row does not exist yet (the in-flight window). The hook is synchronous and
  // never throws: it runs inside the row's try, where a throw would be swallowed.
  let hookCalls = 0;
  let inflightVariant = null;
  setRevertBeforeWriteHook((record) => {
    hookCalls += 1;
    if (hookCalls === 2) {
      inflightVariant = record.variantId;
      shopify.setLivePrice(record.variantId, bPrice);
    }
  });

  const writesBefore = shopify.mutations.length;
  let result;
  try {
    result = await revertCampaignPrices({
      admin: shopify.admin,
      shop: SHOP,
      campaignId: "camp-s17",
    });
  } finally {
    setRevertBeforeWriteHook(null);
  }
  const revertWrites = shopify.mutations.length - writesBefore;

  const otherVariant = VARS.find((v) => v !== inflightVariant);
  const blockedRow = result.results.find((r) => r.variantId === inflightVariant);
  const histRows = await prisma.priceHistory.findMany({
    where: { shop: SHOP, campaignId: "camp-s17" },
    select: { variantId: true, revertStatus: true },
  });
  const statusOf = (v) => histRows.find((r) => r.variantId === v)?.revertStatus ?? null;
  const camp = await prisma.campaign.findFirst({ where: { id: "camp-s17", shop: SHOP } });

  console.log(`  S17 trace: in-flight publish landed on ${inflightVariant}; other row=${otherVariant}`);
  console.log(
    `    live(${otherVariant})=${shopify.getLivePrice(otherVariant)}  live(${inflightVariant})=${shopify.getLivePrice(inflightVariant)}  revertWrites=${revertWrites}`,
  );

  check(
    "S17-precondition: the in-flight publish was applied while the second row was being processed",
    hookCalls === 2 && inflightVariant !== null,
    `hookCalls=${hookCalls}, inflightVariant=${inflightVariant}`,
  );
  check(
    "S17-write: only the first row was written; the second was blocked before mutating",
    revertWrites === 1,
    revertWrites === 1
      ? "one write (first row) — the in-flight row was not written"
      : `revertWrites=${revertWrites} (expected 1): the second row was judged on a stale price`,
  );
  check(
    "S17-first-row: the first row was restored to its oldPrice",
    shopify.getLivePrice(otherVariant) === 100,
    `live(${otherVariant})=${shopify.getLivePrice(otherVariant)} (expected 100)`,
  );
  check(
    "S17-inflight-survives: the in-flight publish price is intact on the second row",
    shopify.getLivePrice(inflightVariant) === bPrice,
    shopify.getLivePrice(inflightVariant) === bPrice
      ? `live(${inflightVariant})=${bPrice}`
      : `BUG: revert overwrote the in-flight publish — live=${shopify.getLivePrice(inflightVariant)}, expected ${bPrice}`,
  );
  check(
    "S17-row-result: the blocked row is reported as a re-check block, not as success or protected",
    blockedRow?.success === false &&
      blockedRow?.recheckBlocked === true &&
      blockedRow?.superseded !== true &&
      String(blockedRow?.error ?? "").includes("Price changed during revert"),
    `success=${blockedRow?.success}, recheckBlocked=${blockedRow?.recheckBlocked}, superseded=${blockedRow?.superseded}, error=${String(blockedRow?.error ?? "").slice(0, 60)}`,
  );
  check(
    "S17-counts: one restored, one failed, none protected",
    result.restoredCount === 1 && result.failedCount === 1 && result.supersededCount === 0,
    `restored=${result.restoredCount}, failed=${result.failedCount}, superseded=${result.supersededCount}`,
  );
  check(
    "S17-ledger: first row reverted, blocked row failed, campaign partial",
    statusOf(otherVariant) === "reverted" &&
      statusOf(inflightVariant) === "failed" &&
      camp?.status === "partial",
    `${otherVariant}=${statusOf(otherVariant)}, ${inflightVariant}=${statusOf(inflightVariant)}, campaign=${camp?.status}`,
  );
}

// ===========================================================================
// SCENARIO 18 — ownership re-check in isolation: a publish that re-applies the
// SAME price is invisible to the live-price check; only the ledger shows it
// ===========================================================================
async function scenario18() {
  console.log(
    "\n=== SCENARIO 18: ownership re-check in isolation (same-price publish lands mid-revert) ===",
  );
  console.log(
    "    (EXPECTED TO PASS. Fails if the fresh ownership re-read is removed: the live price",
  );
  console.log(
    "     still equals the campaign price, so the price check alone would authorize the write.)",
  );

  const shopify = makeMockAdmin();
  const VARIANT_S18 = "var-s18-same";
  await seedCampaign("camp-s18-a", "S18 campaign A (being reverted)");
  await seedCampaign("camp-s18-b", "S18 campaign B (same price, published mid-revert)");
    // A is seeded an hour old with no completedAt (a legacy-shaped row). Without the age gap,
  // A's createdAt and B's completedAt can fall in the same millisecond and tie.
  await seedHistory("camp-s18-a", "batch-s18-a", 100, 120, {
  variantId: VARIANT_S18,
  createdAt: new Date(Date.now() - 60 * 60 * 1000),
});
  shopify.setLivePrice(VARIANT_S18, 120);

  let hookCalls = 0;
  let hookError = null;
  let priceAfterPublish = null;
  setRevertBeforeWriteHook(async () => {
    hookCalls += 1;
    try {
      // B re-applies the same price (120 -> 120). The storefront price does not move,
      // so the fresh live-price check cannot see it; only B's ledger row can.
      await recordSuccessfulPriceChangeS14Call({
        shop: SHOP,
        campaignId: "camp-s18-b",
        productId: "gid://shopify/Product/1",
        variantId: VARIANT_S18,
        oldPrice: 120,
        newPrice: 120,
        batchId: "batch-s18-b",
        completedAt: new Date(),
      });
      priceAfterPublish = shopify.getLivePrice(VARIANT_S18);

    } catch (err) {
      // Never throw from the hook (it would be swallowed as a row failure).
      hookError = err;
    }
  });

  const writesBefore = shopify.mutations.length;
  let result;
  try {
    result = await revertCampaignPrices({
      admin: shopify.admin,
      shop: SHOP,
      campaignId: "camp-s18-a",
    });
  } finally {
    setRevertBeforeWriteHook(null);
  }
  const revertWrites = shopify.mutations.length - writesBefore;

  const bRow = await prisma.priceHistory.findFirst({
    where: { shop: SHOP, campaignId: "camp-s18-b" },
    select: { id: true },
  });
  const aRow = await prisma.priceHistory.findFirst({
    where: { shop: SHOP, campaignId: "camp-s18-a" },
    select: { revertStatus: true },
  });
  const camp = await prisma.campaign.findFirst({ where: { id: "camp-s18-a", shop: SHOP } });
  const row = result.results[0];

  console.log(
    `  S18 trace: live price after B's publish=${priceAfterPublish} (campaignPrice=120, so the price check passes); revertWrites=${revertWrites}`,
  );

  check(
    "S18-precondition: B's same-price publish was recorded and the live price still equals the campaign price",
    hookError === null && bRow !== null && priceAfterPublish === 120,
    `hookError=${hookError ? String(hookError.message ?? hookError) : "none"}, bRow=${bRow ? "present" : "missing"}, live=${priceAfterPublish}`,
  );
  check(
    "S18-hook: exactly one hook call",
    hookCalls === 1,
    `hookCalls=${hookCalls} (expected 1)`,
  );
  check(
    "S18-write: the ownership re-check blocks the write (zero Shopify writes)",
    revertWrites === 0,
    revertWrites === 0
      ? "no write issued — the ledger showed a newer owner"
      : `revertWrites=${revertWrites} (expected 0): the revert overwrote B with A's old price`,
  );
  check(
    "S18-price: B's price is intact",
    shopify.getLivePrice(VARIANT_S18) === 120,
    `live=${shopify.getLivePrice(VARIANT_S18)} (expected 120)`,
  );
  check(
    "S18-row-result: reported as protected (superseded) and pointing at B's history row",
    row?.superseded === true &&
      row?.recheckBlocked !== true &&
      bRow !== null &&
      row?.supersededByHistoryId === bRow.id &&
      result.supersededCount === 1 &&
      result.restoredCount === 0 &&
      result.failedCount === 0,
    `superseded=${row?.superseded}, recheckBlocked=${row?.recheckBlocked}, by=${row?.supersededByHistoryId}, B=${bRow?.id}, counts restored=${result.restoredCount}/failed=${result.failedCount}/superseded=${result.supersededCount}`,
  );
  check(
    "S18-ledger: A's row is superseded and campaign A is partial",
    aRow?.revertStatus === "superseded" && camp?.status === "partial",
    `A.revertStatus=${aRow?.revertStatus}, campaign=${camp?.status}`,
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
  await scenario9b();
  await scenario10();
  await scenario11();
  await scenario12();
  await scenario13();
  await scenario14();
  await scenario15();
  await scenario16();
  await scenario17();
  await scenario18();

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
  console.log("EXPECTED RESULT (after Change 001, Stage 5a in place):");
  console.log("  Every check PASSES and the exit code is 0. Any FAIL is a regression.");
  console.log("  S1-S8   ownership, fetch-failure hotfix, supersession, retryFailedOnly revert");
  console.log("  S9b     static guard: price-write mutations only in the approved allowlist");
  console.log("          (the retry-failed route and old S9 were retired in Change 001;");
  console.log("           S9 evidence is preserved in commit c3cd1d3)");
  console.log("  S10-S13 worker expiry via processExpiredWindow (gate, overlap, stale, idempotent)");
  console.log("  S14     completed publish during a paused revert: re-check blocks the write");
  console.log("  S15     in-flight publish (Shopify write landed, ledger not yet): live-price");
  console.log("          re-check blocks the write; proves an ownership-only check is insufficient");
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
