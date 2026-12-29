#!/usr/bin/env node
/**
 * Task 2 migration runner — PriceHistory supersession columns + indexes.
 *
 * Executes prisma/sql/task2_supersession.sql against ONE database, chosen by
 * the DATABASE_URL / DIRECT_URL in .env. It is deliberately NOT wired into
 * `npm run setup`, so it can never run against a shared database implicitly.
 *
 * Usage (from the project root, on Windows cmd):
 *     node --env-file=.env scripts\apply-task2-supersession.mjs            -> dry run, prints target only
 *     node --env-file=.env scripts\apply-task2-supersession.mjs --yes      -> applies the DDL
 *
 * Safety properties:
 *   - refuses to run without --yes (never applies by accident)
 *   - prints the target host/database (password never printed) before and after
 *   - additive + idempotent DDL only (ADD COLUMN IF NOT EXISTS / CREATE INDEX IF NOT EXISTS)
 *   - verifies the resulting columns and indexes from information_schema
 */

import { PrismaClient } from "@prisma/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const sqlPath = path.join(rootDir, "prisma", "sql", "task2_supersession.sql");

const REQUIRED_COLUMNS = ["supersededByHistoryId", "completedAt"];
const REQUIRED_INDEXES = [
  "PriceHistory_shop_variantId_idx",
  "PriceHistory_shop_variantId_completedAt_idx",
  "PriceHistory_supersededByHistoryId_idx",
];

function describeTarget(rawUrl) {
  if (!rawUrl) return "(no url configured)";
  try {
    const parsed = new URL(rawUrl);
    const database = parsed.pathname.replace(/^\//, "") || "(default)";
    return `${parsed.hostname}:${parsed.port || "default"}/${database}`;
  } catch {
    return "(unparseable url)";
  }
}

function loadStatements() {
  const raw = readFileSync(sqlPath, "utf8");
  const withoutComments = raw
    .split(/\r?\n/)
    .filter((line) => !line.trim().startsWith("--"))
    .join("\n");
  return withoutComments
    .split(";")
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

async function main() {
  const apply = process.argv.includes("--yes");
  const connectionUrl = process.env.DIRECT_URL || process.env.DATABASE_URL;

  console.log("=".repeat(72));
  console.log("Price Polish — Task 2 migration: PriceHistory supersession");
  console.log("=".repeat(72));
  console.log(`SQL file        : prisma/sql/task2_supersession.sql`);
  console.log(`Target database : ${describeTarget(connectionUrl)}`);
  console.log(`Using           : ${process.env.DIRECT_URL ? "DIRECT_URL" : "DATABASE_URL"}`);
  console.log("");

  if (!connectionUrl) {
    console.error("FATAL: neither DIRECT_URL nor DATABASE_URL is set (run with --env-file=.env).");
    process.exit(2);
  }

  const prisma = new PrismaClient();

  try {
    const before = await inspect(prisma);
    console.log("Before:");
    console.log(`  columns present : ${before.columns.join(", ") || "(none)"}`);
    console.log(`  indexes present : ${before.indexes.join(", ") || "(none)"}`);
    console.log("");

    if (!apply) {
      const missing = [
        ...REQUIRED_COLUMNS.filter((column) => !before.columns.includes(column)),
        ...REQUIRED_INDEXES.filter((index) => !before.indexes.includes(index)),
      ];
      console.log("DRY RUN — nothing was changed.");
      console.log(`Would create: ${missing.join(", ") || "(nothing — already applied)"}`);
      console.log("");
      console.log("Re-run with --yes to apply to THIS database:");
      console.log("  node --env-file=.env scripts\\apply-task2-supersession.mjs --yes");
      return;
    }

    const statements = loadStatements();
    console.log(`Applying ${statements.length} statement(s)...`);
    for (const statement of statements) {
      const summary = statement.replace(/\s+/g, " ").slice(0, 90);
      await prisma.$executeRawUnsafe(statement);
      console.log(`  ok: ${summary}`);
    }

    const after = await inspect(prisma);
    console.log("");
    console.log("After:");
    console.log(`  columns present : ${after.columns.join(", ") || "(none)"}`);
    console.log(`  indexes present : ${after.indexes.join(", ") || "(none)"}`);

    const missingColumns = REQUIRED_COLUMNS.filter((c) => !after.columns.includes(c));
    const missingIndexes = REQUIRED_INDEXES.filter((i) => !after.indexes.includes(i));

    if (missingColumns.length > 0 || missingIndexes.length > 0) {
      console.error("");
      console.error(
        `FAILED verification — missing columns: ${missingColumns.join(", ") || "none"}; ` +
          `missing indexes: ${missingIndexes.join(", ") || "none"}`
      );
      process.exitCode = 1;
      return;
    }

    const totalRows = await prisma.priceHistory.count();
    const supersededRows = await prisma.priceHistory.count({
      where: { supersededByHistoryId: { not: null } },
    });
    console.log("");
    console.log("Ledger state:");
    console.log(`  PriceHistory rows            : ${totalRows}`);
    console.log(`  rows with a supersession link: ${supersededRows}`);
    console.log(`  rows awaiting backfill review: ${totalRows - supersededRows} (NULL link)`);
    console.log("");
    console.log("MIGRATION APPLIED SUCCESSFULLY.");
    console.log("Next: node --env-file=.env tests\\revert-regression.test.mjs");
  } catch (error) {
    console.error("");
    console.error("FATAL MIGRATION ERROR:", error?.message ?? error);
    process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

async function inspect(prisma) {
  const columnRows = await prisma.$queryRawUnsafe(
    `SELECT column_name FROM information_schema.columns
     WHERE table_name = 'PriceHistory' AND column_name IN ('supersededByHistoryId','completedAt')
     ORDER BY column_name`
  );
  const indexRows = await prisma.$queryRawUnsafe(
    `SELECT indexname FROM pg_indexes
     WHERE tablename = 'PriceHistory' AND indexname LIKE 'PriceHistory_%'
     ORDER BY indexname`
  );
  return {
    columns: columnRows.map((row) => row.column_name),
    indexes: indexRows.map((row) => row.indexname),
  };
}

main();
