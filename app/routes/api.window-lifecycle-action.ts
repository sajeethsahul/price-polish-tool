import type { ActionFunctionArgs, LoaderFunctionArgs } from "react-router";
import prisma from "../db.server";
import { authenticate } from "../shopify.server";
import { cors, handlePreflight } from "../utils/cors";
import { revertCampaignPrices } from "../utils/revert.server";
import { resolveWindowLifecycleState } from "../utils/window-lifecycle";
import { applyLocaleFromSession, t } from "../utils/i18n";

export const loader = async ({ request }: LoaderFunctionArgs) => {
  const preflight = handlePreflight(request);
  if (preflight) return preflight;

  applyLocaleFromSession(null);
  return cors(new Response(JSON.stringify({ error: t("server.methodNotAllowed") }), {
    status: 405,
    headers: { "Content-Type": "application/json" },
  }));
};

export const action = async ({ request }: ActionFunctionArgs) => {
  const preflight = handlePreflight(request);
  if (preflight) return preflight;

  const auth = await authenticate.admin(request);
  if (!auth?.session || !auth?.admin) {
    applyLocaleFromSession(auth?.session);
    throw new Response(t("server.unauthorized"), { status: 401 });
  }

  const { session, admin } = auth;
  applyLocaleFromSession(session);
  const shop = session.shop;
  const body = await request.json().catch(() => ({}));

  // EXCEPTION: Restore actions (e.g. stop-window / restore) must NOT be blocked by billing
  const isRestoreAction = body?.mode === "restore" || body?.action === "stop-window";

  if (!isRestoreAction) {
    const sub = await prisma.subscription.findFirst({
      where: { shop },
      select: { status: true, plan: true },
    });

    const activeStates = ["ACTIVE", "PENDING", "active", "trialing", "free"];
    const isActive = sub && activeStates.includes(sub.status);

    if (!isActive) {
      return cors(
        new Response(
          JSON.stringify({ error: t("errors.subscriptionRequired") }),
          {
            status: 403,
            headers: { "Content-Type": "application/json" },
          }
        )
      );
    }
  }

  const campaignId =
    typeof body?.campaignId === "string" && body.campaignId.length > 0
      ? body.campaignId
      : null;
  const requestedAction =
    body?.action === "cancel-schedule" || body?.action === "stop-window"
      ? body.action
      : null;

  if (!campaignId || !requestedAction) {
    return cors(new Response(JSON.stringify({ error: t("server.chooseValidWindowAction") }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    }));
  }

  const [campaign, job, counts] = await Promise.all([
    (prisma.campaign as any).findFirst({
      where: {
        id: campaignId,
        shop,
        source: "schedule-window",
      },
      select: {
        id: true,
        title: true,
        status: true,
        source: true,
        runAt: true,
        windowEndAt: true,
      },
    }),
    (prisma.scheduledJob as any).findFirst({
      where: {
        shop,
        campaignId,
        mode: "time-window",
      },
      orderBy: { createdAt: "desc" },
      select: {
        id: true,
        status: true,
        runAt: true,
        windowEndAt: true,
        restoredAt: true,
      },
    }),
    prisma.priceHistory.groupBy({
      by: ["revertStatus"],
      where: { shop, campaignId },
      _count: { _all: true },
    }),
  ]);

  if (!campaign || !job) {
    return cors(new Response(JSON.stringify({ error: t("server.windowNotFound") }), {
      status: 404,
      headers: { "Content-Type": "application/json" },
    }));
  }

  const totalTrackedCount = counts.reduce((total, row) => total + row._count._all, 0);
  const revertedCount = counts
    .filter((row) => row.revertStatus === "reverted")
    .reduce((total, row) => total + row._count._all, 0);
  const unrecoverableCount = counts
    .filter((row) => row.revertStatus === "unrecoverable")
    .reduce((total, row) => total + row._count._all, 0);

  const runtimeState = resolveWindowLifecycleState({
    status: campaign.status,
    source: campaign.source,
    runAt: campaign.runAt ?? job.runAt,
    windowEndAt: campaign.windowEndAt ?? job.windowEndAt,
    restoredAt: job.restoredAt,
    totalTrackedCount,
    revertedCount,
    unrecoverableCount,
  });

  if (requestedAction === "cancel-schedule") {
    if (runtimeState !== "scheduled-window") {
      return cors(new Response(JSON.stringify({
        error: t("server.windowAlreadyStarted"),
      }), {
        status: 409,
        headers: { "Content-Type": "application/json" },
      }));
    }

    await prisma.$transaction([
      (prisma.scheduledJob as any).updateMany({
        where: {
          shop,
          campaignId,
          status: { in: ["pending", "processing"] },
        },
        data: { status: "cancelled" },
      }),
      (prisma.campaign as any).updateMany({
        where: { id: campaignId, shop },
        data: { status: "cancelled-window" },
      }),
      prisma.stagedPrice.deleteMany({ where: { shop, campaignId } }),
      prisma.activityLog.create({
        data: {
          shop,
          action: "WINDOW_CANCELLED",
          meta: { campaignId, jobId: job.id },
        },
      }),
    ]);

    return cors(new Response(JSON.stringify({
      success: true,
      status: "cancelled-window",
      message: t("server.windowCancelled"),
    }), {
      headers: { "Content-Type": "application/json" },
    }));
  }

  if (runtimeState !== "active-window") {
    return cors(new Response(JSON.stringify({
      error: t("server.windowNotActive"),
    }), {
      status: 409,
      headers: { "Content-Type": "application/json" },
    }));
  }

  const restoreResult = await revertCampaignPrices({
    admin,
    shop,
    campaignId,
    successCampaignStatus: "window-stopped",
  });

  const restoredCleanly =
    restoreResult.terminal ||
    (restoreResult.success &&
      restoreResult.failedCount === 0 &&
      restoreResult.unrecoverableCount === 0 &&
      // Rows shielded by supersession were NOT restored, so a window that had
      // any of them must not be reported as cleanly restored.
      restoreResult.supersededCount === 0);

  await prisma.$transaction([
    (prisma.scheduledJob as any).updateMany({
      where: {
        shop,
        campaignId,
        status: { in: ["active-window", "restoring"] },
      },
      data: {
        status: restoredCleanly ? "window-stopped" : "restore-failed",
        restoredAt: new Date(),
      },
    }),
    (prisma.campaign as any).updateMany({
      where: { id: campaignId, shop },
      data: { status: restoredCleanly ? "window-stopped" : "partial" },
    }),
    prisma.stagedPrice.deleteMany({ where: { shop, campaignId } }),
    prisma.activityLog.create({
      data: {
        shop,
        action: "WINDOW_STOPPED",
        meta: {
          campaignId,
          jobId: job.id,
          restoredCount: restoreResult.restoredCount,
          failedCount: restoreResult.failedCount,
          unrecoverableCount: restoreResult.unrecoverableCount,
          supersededCount: restoreResult.supersededCount,
        },
      },
    }),
  ]);

  return cors(new Response(JSON.stringify({
    success: restoreResult.success || restoreResult.terminal,
    status: restoredCleanly ? "window-stopped" : "partial",
    restoredCount: restoreResult.restoredCount,
    failedCount: restoreResult.failedCount,
    unrecoverableCount: restoreResult.unrecoverableCount,
    supersededCount: restoreResult.supersededCount,
    message: restoredCleanly
      ? t("server.windowRestored")
      : t("server.windowPartialRestore"),
  }), {
    headers: { "Content-Type": "application/json" },
  }));
};
