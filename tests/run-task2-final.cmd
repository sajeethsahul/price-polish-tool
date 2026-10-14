@echo off
REM ============================================================
REM  Task 2 FINAL verification - raw output only, no paraphrase
REM  A) Migration promotion (no shadow DB needed):
REM     1. Create migration folder from task2_supersession.sql
REM     2. Print BOTH files for side-by-side confirmation
REM     3. prisma migrate resolve --applied
REM     4. prisma migrate status
REM  B) Full regression suite (8 scenarios incl. new 4b)
REM  All raw command output -> ScriptRanResult.txt
REM ============================================================
setlocal EnableDelayedExpansion
cd /d e:\Shopify\price-polish-tool

> ScriptRanResult.txt echo ============ TASK 2 FINAL: MIGRATION PROMOTION ============
>> ScriptRanResult.txt echo.

set "MIG_NAME=20261005120000_pricehistory_supersession"
set "MIG_DIR=prisma\migrations\%MIG_NAME%"

>> ScriptRanResult.txt echo --- [1/4] Create migration folder ---
if not exist "%MIG_DIR%" mkdir "%MIG_DIR%"
copy /y prisma\sql\task2_supersession.sql "%MIG_DIR%\migration.sql" >> ScriptRanResult.txt 2>&1
>> ScriptRanResult.txt echo created: %MIG_DIR%\migration.sql

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [2/4] migration.sql content ---
>> ScriptRanResult.txt 2>&1 type "%MIG_DIR%\migration.sql"
>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [2b/4] original prisma\sql\task2_supersession.sql content (compare) ---
>> ScriptRanResult.txt 2>&1 type prisma\sql\task2_supersession.sql
>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [2c/4] byte-level comparison (fc) ---
>> ScriptRanResult.txt 2>&1 fc /b prisma\sql\task2_supersession.sql "%MIG_DIR%\migration.sql"

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [3/4] npx prisma migrate resolve --applied %MIG_NAME% ---
>> ScriptRanResult.txt 2>&1 npx prisma migrate resolve --applied %MIG_NAME%

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- [4/4] npx prisma migrate status ---
>> ScriptRanResult.txt 2>&1 npx prisma migrate status

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo ============ TASK 2 FINAL: FULL REGRESSION SUITE ============
>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt 2>&1 node --env-file=.env tests\revert-regression.test.mjs

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo ============ END ============
type ScriptRanResult.txt
pause
