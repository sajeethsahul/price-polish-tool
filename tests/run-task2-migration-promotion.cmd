@echo off
REM ============================================================
REM  Task 2 item 1 - Migration promotion (RAW OUTPUT CAPTURED)
REM  1. Generate migration SQL via `prisma migrate diff` (safe,
REM     no DB access, no reset prompt) from migration history ->
REM     current schema.
REM  2. Create prisma/migrations/<ts>_pricehistory_supersession/
REM     with that SQL (it is already applied locally via script,
REM     so we register it, not re-apply it).
REM  3. `prisma migrate resolve --applied <name>` to reconcile.
REM  4. `prisma migrate status` - must be clean.
REM  ALL RAW COMMAND OUTPUT -> ScriptRanResult.txt
REM ============================================================
setlocal EnableDelayedExpansion
cd /d e:\Shopify\price-polish-tool

> ScriptRanResult.txt echo ===== TASK 2 ITEM 1: MIGRATION PROMOTION =====
>> ScriptRanResult.txt echo.

set "MIG_NAME=20261005120000_pricehistory_supersession"
set "MIG_DIR=prisma\migrations\%MIG_NAME%"

>> ScriptRanResult.txt echo --- [1/5] prisma migrate diff (migration history -^> schema.prisma) ---
>> ScriptRanResult.txt 2>&1 npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --shadow-database-url "%SHADOW_DATABASE_URL%" --script
>> ScriptRanResult.txt 2>&1 npx prisma migrate diff --from-migrations prisma/migrations --to-schema-datamodel prisma/schema.prisma --script

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [2/5] Write migration folder %MIG_DIR% ---
if not exist "%MIG_DIR%" mkdir "%MIG_DIR%"
copy /y prisma\sql\task2_supersession.sql "%MIG_DIR%\migration.sql" >> ScriptRanResult.txt 2>&1
>> ScriptRanResult.txt echo --- migration.sql content: ---
>> ScriptRanResult.txt 2>&1 type "%MIG_DIR%\migration.sql"

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [3/5] prisma migrate resolve --applied %MIG_NAME% ---
>> ScriptRanResult.txt 2>&1 npx prisma migrate resolve --applied %MIG_NAME%

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [4/5] npx prisma migrate status ---
>> ScriptRanResult.txt 2>&1 npx prisma migrate status

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [5/5] Diff against applied migrations (must be empty/no-op) ---
>> ScriptRanResult.txt 2>&1 npx prisma migrate diff --from-migrations prisma/migrations --to-url %DIRECT_URL% --script --shadow-database-url %SHADOW_DATABASE_URL%

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo ===== DONE - paste ScriptRanResult.txt back =====
type ScriptRanResult.txt
pause
