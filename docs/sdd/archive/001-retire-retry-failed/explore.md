

Plan mode blocks creating docs/sdd/changes/001-retry-failed-ledger/explore.md. The explore findings are below, with line numbers from git grep -n and file reads. Toggle to 
Act Mode (⌘⇧A) if you want that file written as-is.

1. Client callers
None. git grep -n "/api/retry-failed" outside .react-router and tests/.generated hits only tests/revert-regression.test.mjs:1341.

That test sends:


{ "failedItems": ["var-s9-protected", "var-s9-legit"] }
an array of bare variant id strings (tests/revert-regression.test.mjs:1344).

It reads the JSON body and checks retried / stillFailed (:1376-1377) and stillFailed.includes(PROTECTED) (:1457). It does not render UI. It also looks for skipped / protected, which the route never returns.

No app file reads retried, stillFailed, or success from this route. app._index.tsx only posts to /api/push-storefront (:1042, :2364, :2423) and uses data.applied, data.failed, data.remaining (:2440, :2449). It never reads failedItems from that response either (git grep failedItems in app._index.tsx / app.bulk.tsx / app.rules.tsx / app.preview.tsx returned no matches).

retryFailedOnly in app._index.tsx:1896 and app.campaign-history.tsx:1010 is a different endpoint (api.undo-price / revert), not this route.

2. StagedPrice create / delete
Model (prisma/schema.prisma:152-166): id, shop, variantId, stagedPrice Float, originalPrice Float, createdAt DateTime @default(now()), campaignId?, isManual default false, productId?. No @updatedAt. Indexes: [shop, campaignId], [campaignId], [shop, variantId]. No unique on (shop, variantId).

Creates:

app/utils/staging.server.ts:113-116 — deleteMany where { shop, campaignId } if campaignId is set, else { shop }, then createMany. createdAt is omitted, so Prisma sets now() on every re-stage. Re-stage is delete-then-insert, not an update, so createdAt is the time of this staging pass, not the first time the variant was staged.
app/routes/auth.login/api.staging-price.ts:80-87 — createMany of shop, variantId, stagedPrice, originalPrice only. No preceding delete. createdAt again defaults to insert time.
Deletes (none of these are api.retry-failed.ts):

api.push-storefront.ts:401 — delete({ where: { id: item.id } }) only after Shopify userErrors are empty and recordSuccessfulPriceChange returns.
api.publish-lifecycle-action.ts:122 — deleteMany({ shop, campaignId }) on cancel.
api.window-lifecycle-action.ts:163 and :223 — cancel-schedule and stop-window.
worker.server.ts:436 — after a clean window auto-restore.
worker.server.ts:648 — expired window cancelled before publish.
api.retry-failed.ts does not delete StagedPrice rows after success. Grep of stagedPrice.delete has no hit in that file. The success branch only increments success (api.retry-failed.ts:61).

3. Route action
app/routes/api.retry-failed.ts exports only action (:9-84). No loader.

:10-11 preflight.
:13-17 authenticate.admin; 401 if no session/admin.
:19-21 shop + locale.
:23-24 requireActiveBilling; 403 + CORS if non-null.
:27-34 body.failedItems must be an array; else 400 server.invalidFailedItems.
:37-42 stagedPrice.findMany({ shop, variantId: { in: failedItems } }).
:44-66 loop: interpolated GraphQL productVariantUpdate with gid://shopify/ProductVariant/${item.variantId} and price: "${item.stagedPrice}". Does not read response.json(), userErrors, or productVariant. Catch increments failed and pushes item.variantId to stillFailed.
:68-71 logActivity(shop, "RETRY_FAILED", { success, failed }).
:73-77 { success: true, retried: success, stillFailed }.
:79-82 outer catch → 500 server.retryFailed.
success: true is a constant, not “all retried”. failed is logged but not returned.

4. recordSuccessfulPriceChange
app/utils/history-supersession.server.ts:45-60, function :90-92.

Required on the type: shop, variantId, batchId, oldPrice, newPrice. Runtime only throws if variantId is empty (:93-96). batchId and oldPrice are not runtime-checked; both are written (:115, :119).

Optional: campaignId?, productId?, oldCompareAtPrice?, isManual?, completedAt? (defaults to new Date() at :98).

api.bulk-price.ts:155-168 passes:

param	value
shop	session shop
campaignId	null
productId	group productId
variantId	v.variantId
oldPrice	parseShopifyPrice(v.oldPrice)
oldCompareAtPrice	parsed v.compareAtPrice or null
newPrice	parseShopifyPrice(v.newPrice)
isManual	v.isManual || false
batchId	crypto.randomUUID() from :86
completedAt	new Date() taken once per product group at :152
api.retry-failed.ts does not import or call this helper (git grep recordSuccessfulPriceChange has no hit in that file).

5. requireActiveBilling
app/utils/billing-protection.server.ts:32-61. Reads cached Subscription via getSubscriptionStatus(shop) (billing-status.server.ts:72-83), which findUniques { status } and normalizes it. Does not call Shopify.

Returns:

null if isBillingActive(status) — statuses active, trialing, free (billing-status.server.ts:15, :43-44).
{ success: false, code: "BILLING_UNKNOWN", message: "Billing status could not be verified..." } if no row (:37-45).
{ success: false, code: "BILLING_INACTIVE", message: "An active subscription is required..." } otherwise (:56-60).
The route turns a non-null result into HTTP 403 (api.retry-failed.ts:24). normalizeBillingStatus maps raw "PENDING" / "pending" to "expired" (billing-status.server.ts:33), so this guard treats pending as inactive. That differs from api.bulk-price.ts:44-45, which treats PENDING / pending as active. Not exercised by the retry route itself.

6. Tests and i18n
Tests: only tests/revert-regression.test.mjs (route bundled at :142-144, invoked at :1340-1344). Assertions: S9-reached-handler (:1374-1385), S9-retry-failed-route policy-dependent (:1421-1429), S9-unrecorded-write (:1445-1451), S9-retry-failed-response (:1453-1464), S9-control (:1468-1472). Also mentioned in tests/run-revert-regression.cmd (git grep lines 5, 29, 30).

i18n, all under "server":

en.default.json:1484 invalidFailedItems = "Invalid failedItems"
en.default.json:1485 retryFailed = "Retry failed"
same keys: de.json:1453-1454, es.json:1454-1455, fr.json:1453-1454, it.json:1442-1443, nl.json:1442-1443, pt-BR.json:1442-1443
No locale key for the success payload (retried / stillFailed). RETRY_FAILED is an activity-log action string, not an i18n key (api.retry-failed.ts:68).

7. Edge cases visible in code
Partial failure mid-loop: one variant’s thrown error is caught (:62-65); the loop continues. Response is still success: true. Already-written variants are not rolled back. No ledger row and no staged-row delete either way.
GraphQL userErrors are not failures. The mutation result is never parsed (:50-59). A 200 with userErrors (deleted variant, invalid price) increments success and is omitted from stillFailed.
Duplicate variantIds in failedItems: { in: failedItems } does not dedupe (:40). Multiple StagedPrice rows for one variant are all written (:48), because there is no unique constraint (schema.prisma:163-165).
IDs requested but not staged are dropped. They are not in stillFailed (:46 only grows in catch).
GID vs numeric: the route always prefixes gid://shopify/ProductVariant/ (:53). A staged id that is already a GID becomes a double GID. findMany is exact match (:40), so a numeric request does not find a GID row.
Variant deleted in Shopify: no productVariant null check and no userErrors check, so this is counted as success unless the client throws.
Rows already at target: no compare to live price or PriceHistory.newPrice. The staged price is written again.
No ownership check before write (what S9 observes at tests/revert-regression.test.mjs:1414-1428).
stagedPrice is interpolated raw (:54). Non-finite values are not rejected here (push-storefront rejects <= 0 at api.push-storefront.ts:313-316; this route does not).
Empty failedItems array passes the array check (:30) and returns { success: true, retried: 0, stillFailed: [] }.
No productId on the mutation. productVariantUpdate is the legacy mutation; current publish paths use productVariantsBulkUpdate and require productId (`api.push-storefront.ts:321


SDD Explore for Change 001: make api.retry-failed.ts record its Shopify price writes in the ledger. READ-ONLY. The only file you may create is docs/sdd/changes/001-retry-failed-ledger/explore.md. No code edits.
Report, with line numbers from git grep -n (never from memory):
1. Every caller of this route in client code: what payload it sends (failedItems shape) and what it renders from the response (retried, stillFailed, success).
2. Where StagedPrice rows are created and deleted. Fields, what createdAt means on re-stage, and whether the route deletes rows after success.
3. The full route action, with line numbers.
4. recordSuccessfulPriceChange: signature, required vs optional params (oldPrice, campaignId, batchId), and what api.bulk-price.ts passes for each.
5. requireActiveBilling: what it checks and returns.
6. Any existing tests or i18n keys that reference retry-failed.
7. Edge cases you can see: partial failure mid-loop, duplicate variantIds, variant deleted in Shopify, rows already at target.
End with open questions only you cannot answer from code. Do not propose a design yet.



I have all the evidence I need. Writing the explore document now (the only file I'm permitted to create).


Cline wants to create a new file:

Insufficient balance. Your Cline Credits balance is $-0.78 (Request ID: plOcDpJQBPekwYhiNBcEEqrrYBtZFKPg)
Current Balance: -0.78