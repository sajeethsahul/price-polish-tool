import {
  Outlet,
  Link,
  useLoaderData,
  redirect,
} from "react-router";
import type { LoaderFunctionArgs } from "react-router";
import { useEffect, useState } from "react";

import {
  AppProvider as PolarisProvider,
  BlockStack,
  Frame,
  Page,
  Text,
  Button,
  Card,
  Toast,
} from "@shopify/polaris";

import {
  AppProvider as ShopifyAppProvider,
} from "@shopify/shopify-app-react-router/react";

import { NavMenu } from "@shopify/app-bridge-react";
import { authenticate, registerWebhooks } from "../shopify.server";
import { recordShopInstall } from "../utils/shop-lifecycle.server";
import {
  BillingStatusBanner,
  type BillingStatusValue,
} from "../components/BillingStatusBanner";
import { t } from "../utils/i18n";
//import { persistBillingStateFromShopify } from "../utils/billing-persistence.server";

// ================= LOADER =================
export const loader = async ({ request }: LoaderFunctionArgs) => {
  const url = new URL(request.url);

  const toTopLevelRedirect = (response: Response): Response => {
    const location = response.headers.get("Location");
    console.log("[REDIRECT TRACE]");
    console.log("REQUEST:", request.url);
    console.log("STATUS:", response.status);
    console.log("LOCATION:", location);
    if (!location) return response;
    if (!location.startsWith("https://admin.shopify.com")) return response;

    const html = `<!doctype html><html><head><meta charset="utf-8" /><meta name="viewport" content="width=device-width,initial-scale=1" /></head><body><script>window.top.location.href=${JSON.stringify(location)};</script></body></html>`;
    return new Response(html, {
      status: 200,
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  };

  // 🔐 AUTH (MANDATORY)
  const auth = await authenticate.admin(request);
  if (auth instanceof Response) {
    console.log("[AUTH/BILLING REDIRECT]");
    console.log("REQUEST:", request.url);
    console.log("STATUS:", auth.status);
    console.log("LOCATION:", auth.headers.get("Location"));
    return toTopLevelRedirect(auth);
  }

  const { admin, session, billing } = auth;

  if (!session?.shop) {
    throw new Response("Unauthorized", { status: 401 });
  }

  const shop = session.shop;

  await registerWebhooks({ session });

  await recordShopInstall({ shop });

  // 🧠 HOST
  let host = url.searchParams.get("host");
  if (!host) {
    const store = shop.replace(".myshopify.com", "");
    host = Buffer.from(`admin.shopify.com/store/${store}`).toString("base64");
  }

  // Check if merchant has completed onboarding
  const { default: prisma } = await import("../db.server");
  const appState = await prisma.appState.findUnique({
    where: { shop },
    select: {
      onboardingFirstRuleAt: true,
      onboardingFirstPreviewAt: true,
      onboardingFirstApplyStartAt: true,
      onboardingFirstApplyAt: true,
      onboardingFirstScheduleAt: true,
      onboardingCompletedAt: true,
      onboardingCelebratedAt: true,
    },
  });
  const isOnboarded =
    Boolean(appState?.onboardingCompletedAt) ||
    Boolean(appState?.onboardingFirstApplyAt);

  // True once the merchant has completed a meaningful wizard milestone.
  // Distinguishes "brand-new install" (all null → force wizard) from
  // "in-progress onboarding" (engaged → allow /app so the merchant can
  // reach the Apply buttons on the dashboard).
  // ApplyStartAt is a transient technical event, not a user milestone.
  // onboardingFirstApplyAt already implies isOnboarded = true, so it
  // never reaches this check.
  const hasOnboardingProgress =
    Boolean(appState?.onboardingFirstRuleAt) ||
    Boolean(appState?.onboardingFirstPreviewAt);

  // Phase 1 (UX): allow explicit revisit of onboarding via ?revisit=1.
  // Preserves the existing guard for all other navigation paths.
  const isRevisit = url.searchParams.get("revisit") === "1";

  console.log("[ONBOARDING CHECK]", {
    shop,
    onboardingCompletedAt: appState?.onboardingCompletedAt ?? null,
    isOnboarded,
    hasOnboardingProgress,
  });

  // Onboarding guard: redirect to /app/welcome for un-onboarded merchants accessing non-welcome routes
  const pathname = url.pathname;
  const isWelcomeRoute = pathname === "/app/welcome";
  const allowedDuringOnboarding = new Set<string>([
    "/app/welcome",
    "/app/rules",
    "/app/preview",
  ]);
  const isAllowedDuringOnboarding = allowedDuringOnboarding.has(pathname);

  if (!isOnboarded && !isAllowedDuringOnboarding && !hasOnboardingProgress) {
    console.log("[ONBOARDING STATE]", {
      isOnboarded,
      onboardingFirstRuleAt: appState?.onboardingFirstRuleAt ?? null,
      onboardingFirstPreviewAt: appState?.onboardingFirstPreviewAt ?? null,
      onboardingFirstApplyAt: appState?.onboardingFirstApplyAt ?? null,
      onboardingFirstScheduleAt: appState?.onboardingFirstScheduleAt ?? null,
      onboardingCompletedAt: appState?.onboardingCompletedAt ?? null,
    });

    const incomingSearchParams = new URLSearchParams(url.searchParams);
    const outgoingSearchParams = new URLSearchParams(url.searchParams);

    if (!outgoingSearchParams.get("host")) {
      outgoingSearchParams.set("host", host);
    }

    const search = outgoingSearchParams.toString();
    const to = `/app/welcome${search ? `?${search}` : ""}`;

    const trackedParams = [
      "embedded",
      "host",
      "id_token",
      "session",
      "timestamp",
      "hmac",
      "locale",
    ];

    const preserved = trackedParams.filter(
      (key) => incomingSearchParams.has(key) && outgoingSearchParams.has(key)
    );
    const lost = trackedParams.filter(
      (key) => incomingSearchParams.has(key) && !outgoingSearchParams.has(key)
    );
    const gained = trackedParams.filter(
      (key) => !incomingSearchParams.has(key) && outgoingSearchParams.has(key)
    );

    console.log("[ONBOARDING REDIRECT]");
    console.log("FROM:", request.url);
    console.log("TO:", to);
    console.log("PRESERVED:", preserved);
    console.log("LOST:", lost);
    console.log("GAINED:", gained);

    return redirect(to);
  }
  if (isOnboarded && isWelcomeRoute && !isRevisit) {
    const outgoingSearchParams = new URLSearchParams(url.searchParams);
    if (!outgoingSearchParams.get("host")) {
      outgoingSearchParams.set("host", host);
    }
    const search = outgoingSearchParams.toString();
    const to = `/app${search ? `?${search}` : ""}`;

    console.log("[ONBOARDING REDIRECT]");
    console.log("FROM:", request.url);
    console.log("TO:", to);

    return redirect(to);
  }

  // 💰 BILLING — DB-FIRST CHECK (🔥 THIS IS THE KEY FIX)
  // New merchants get a free plan record on first entry and use the app
  // immediately. Shopify billing is ONLY consulted when the local DB says
  // the merchant is on the "basic" plan, and only to verify the charge is
  // still active (downgrade to free if cancelled). No redirect, ever.

  // 1) Check local subscription record first
  let subscription = await prisma.subscription.findFirst({
    where: { shop },
    select: { plan: true, status: true },
  });

  const activeStates = ["active", "ACTIVE", "PENDING", "trialing", "free"];

  // 2) If no subscription record exists — create free plan (first install)
  if (!subscription) {
    await prisma.subscription.upsert({
      where: { shop },
      update: {},
      create: {
        shop,
        plan: "free",
        status: "active",
        chargeId: null,
      },
    });
    subscription = { plan: "free", status: "active" };
    console.log(`[BILLING] Created free plan subscription for ${shop}`);
  }

  // 3) Free plan merchants skip billing entirely — no Shopify approval needed
  let hasActivePlan = activeStates.includes(subscription.status);
  let currentPlan = subscription.plan;

  // 4) If merchant has basic plan — verify with Shopify (no redirect)
  if (subscription.plan === "basic") {
    try {
      const isActiveInShopify = await billing.check({
        plans: ["basic"],
        isTest: process.env.NODE_ENV !== "production",
      });
      if (!isActiveInShopify) {
        // Basic plan record exists in DB but not in Shopify —
        // billing was cancelled. Downgrade to free instead of redirecting.
        await prisma.subscription.updateMany({
          where: { shop },
          data: { plan: "free", status: "active" },
        });
        currentPlan = "free";
        hasActivePlan = true;
        console.warn(
          `[BILLING] Basic plan not active in Shopify — downgraded ${shop} to free`
        );
      }
    } catch (billingErr) {
      // Billing check failed — continue with free plan (fail-safe, no block)
      console.warn("[BILLING] Shopify billing check failed — using free plan", {
        shop,
        message: billingErr instanceof Error ? billingErr.message : String(billingErr),
      });
    }
  }

  // hasActivePlan is used downstream for UI rendering
  const billingStatus: BillingStatusValue = (hasActivePlan
    ? subscription.status
    : "none") as BillingStatusValue;

  // 💱 CURRENCY
  let currencyCode = "USD";

  try {
    const response = await admin.graphql(`
      {
        shop {
          currencyCode
        }
      }
    `);

    const data = await response.json();
    currencyCode = data?.data?.shop?.currencyCode || "USD";
  } catch (err) {
    console.error("Currency fetch failed:", err);
  }

  // 🌍 SHOPIFY MARKETS DETECTION
  // Price Polish only manages base-currency prices. When the store has more
  // than one enabled market, Shopify converts base prices per market and the
  // admin previews (base currency) won't match localized storefront prices.
  // Detect once here and surface a warning banner in the dashboard.
  let hasMultipleMarkets = false;
  try {
    const marketsResponse = await admin.graphql(`
      query {
        markets(first: 5) {
          nodes {
            id
            name
            enabled
            primary
          }
        }
      }
    `);
    const marketsData = await marketsResponse.json();
    const marketNodes: Array<{ enabled?: boolean; primary?: boolean }> =
      marketsData?.data?.markets?.nodes ?? [];
    hasMultipleMarkets = marketNodes.some(
      (m) => m.enabled && !m.primary
    );
  } catch (marketsErr: any) {
    console.warn("[MARKETS] detection failed — assuming single market", {
      shop,
      message: marketsErr?.message ?? "unknown",
    });
    hasMultipleMarkets = false;
  }

  return {
    apiKey: process.env.SHOPIFY_API_KEY ?? null,
    shop,
    host,
    currencyCode,
    hasActivePlan,
    hasMultipleMarkets,
    billingStatus,
    currentPlan,
    isOnboarded,
  };
};

// ================= COMPONENT =================
export default function AppLayout() {
  const data = useLoaderData() as any;

  const { apiKey, shop, host, currencyCode, hasActivePlan, hasMultipleMarkets, billingStatus, isOnboarded } = data;
  const [toastContent, setToastContent] = useState<string | null>(null);

  useEffect(() => {
    if (typeof window === "undefined") return;
    const flag = sessionStorage.getItem("pp.billing.restore_initiated");
    if (flag !== "1") return;
    sessionStorage.removeItem("pp.billing.restore_initiated");
    if (hasActivePlan) {
      setToastContent(t("billing.accessRestored"));
    }
  }, [hasActivePlan]);

  const AppContent = (
    <PolarisProvider i18n={{}}>
      <Frame>
        {toastContent ? (
          <Toast content={toastContent} onDismiss={() => setToastContent(null)} />
        ) : null}
        <>
          <NavMenu>
            <Link to="/app">{t("common.nav.dashboard")}</Link>
            {!isOnboarded ? (
              <Link to="/app/welcome">{t("common.nav.getStarted")}</Link>
            ) : null}
            <Link to="/app/campaign-history">{t("common.nav.campaignHistory")}</Link>
            <Link to="/app/rules">{t("common.nav.pricingRules")}</Link>
            <Link to="/app/billing">{t("common.nav.billing")}</Link>
            <Link to="/app/settings">{t("common.nav.settings")}</Link>
            <Link to="/app/help">{t("common.nav.help")}</Link>
            {isOnboarded ? (
              <Link to="/app/welcome?revisit=1">{t("common.nav.revisitSetup")}</Link>
            ) : null}
          </NavMenu>

          <BillingStatusBanner
            status={billingStatus as BillingStatusValue}
            shop={shop}
            host={host}
          />

          {!hasActivePlan ? (
            <Page title={t("common.nav.startFreeTrial")}>
              <Card>
                <BlockStack gap="300">
                  <Text  as="h2"  variant="headingMd">
                    Unlock Price Polish
                  </Text>
                  <Text as="p">
                    Start your 14-day free trial.
                  </Text>
                  <Button
                    variant="primary"
                    onClick={() => {
                      const targetWindow = window.top ?? window;
                      targetWindow.location.href = `/api/billing?shop=${encodeURIComponent(shop)}&host=${encodeURIComponent(host)}`;
                    }}
                  >
                    Start Free Trial
                  </Button>
                </BlockStack>
              </Card>
            </Page>
          ) : (
            <Outlet context={{ currencyCode, hasActivePlan, hasMultipleMarkets, shop, host }} />
          )}
        </>
      </Frame>
    </PolarisProvider>
  );

  if (!apiKey || !host) return AppContent;

  return (
    // @ts-expect-error embedded prop missing from this provider's types
    <ShopifyAppProvider apiKey={apiKey} host={host} embedded>
      {AppContent}
    </ShopifyAppProvider>
  );
}
