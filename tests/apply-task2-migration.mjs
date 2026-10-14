/**
 * Applies prisma/sql/task2_supersession.sql via Prisma ($executeRawUnsafe).
 * Idempotent: every statement uses IF NOT EXISTS, safe to re-run.
 * Run via tests\run-task2-migration.cmd (which prompts first).
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { PrismaClient } from "@prisma/client";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const sqlFile = path.join(root, "prisma", "sql", "task2_supersession.sql");

const prisma = new PrismaClient();

// Split on semicolons at end of statement (no semicolons inside these DDL statements)
const statements = readFileSync(sqlFile, "utf8")
  .split(";")
  .map((s) => s.trim())
  .filter(
    (s) =>
      s.length > 0 && !s.split("\n").every((l) => l.trim().startsWith("--")),
  );

try {
  for (const stmt of statements) {
    process.stdout.write(
      `Executing: ${stmt.split("\n")[0].trim().slice(0, 60)}...\n`,
    );
    await prisma.$executeRawUnsafe(stmt);
  }

  const cols = await prisma.$queryRawUnsafe(`
    SELECT column_name FROM information_schema.columns
    WHERE table_name = 'PriceHistory'
      AND column_name IN ('supersededByHistoryId', 'completedAt')
    ORDER BY column_name
  `);
  console.log(
    "\nColumns now present:",
    cols.map((c) => c.column_name).join(", ") || "(none!)",
  );

  const idx = await prisma.$queryRawUnsafe(`
    SELECT indexname FROM pg_indexes
    WHERE tablename = 'PriceHistory'
      AND indexname LIKE '%variantId%'
    ORDER BY indexname
  `);
  console.log(
    "variantId indexes:",
    idx.map((i) => i.indexname).join(", ") || "(none!)",
  );

  const ok =
    cols.length === 2 &&
    idx.some((i) => i.indexname === "PriceHistory_shop_variantId_idx");
  console.log(`\n${ok ? "MIGRATION OK" : "MIGRATION INCOMPLETE — see above"}`);
  process.exit(ok ? 0 : 1);
} catch (err) {
  console.error("MIGRATION FAILED:", err?.message ?? err);
  process.exit(1);
} finally {
  await prisma.$disconnect();
}
