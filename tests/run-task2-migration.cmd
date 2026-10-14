@echo off
REM ============================================================
REM  Task 2 migration runner - apply prisma/sql/task2_supersession.sql
REM  Run OUTSIDE the IDE session. Prompts before applying.
REM  Delayed expansion is required: connection strings contain
REM  special characters (quotes, ?, =) that break plain %var% tests.
REM ============================================================
setlocal EnableDelayedExpansion
cd /d e:\Shopify\price-polish-tool

> ScriptRanResult.txt echo Collecting env...

set "DBURL="
set "DIRECTURL="
for /f "usebackq tokens=1,* delims==" %%a in (`findstr /b "DATABASE_URL=" .env`) do set "DBURL=%%b"
for /f "usebackq tokens=1,* delims==" %%a in (`findstr /b "DIRECT_URL=" .env`) do set "DIRECTURL=%%b"

rem Strip surrounding double quotes, whatever the value contains
set "DBURL=!DBURL:"=!"
set "DIRECTURL=!DIRECTURL:"=!"

if not defined DBURL (
  >> ScriptRanResult.txt echo ERROR: DATABASE_URL not found in .env
  type ScriptRanResult.txt
  pause
  exit /b 1
)

>> ScriptRanResult.txt echo DATABASE_URL found ^(len !DBURL!^)
if defined DIRECTURL >> ScriptRanResult.txt echo DIRECT_URL found ^(len !DIRECTURL!^)
>> ScriptRanResult.txt echo.

set /p CONFIRM="Apply task2_supersession.sql to THIS database? (y/yes): "
if /i not "!CONFIRM!"=="yes" if /i not "!CONFIRM!"=="y" (
  >> ScriptRanResult.txt echo ABORTED by user - nothing applied.
  type ScriptRanResult.txt
  pause
  exit /b 1
)

set "TARGET=!DBURL!"
if defined DIRECTURL set "TARGET=!DIRECTURL!"

>> ScriptRanResult.txt echo --- Applying migration via Prisma ---
>> ScriptRanResult.txt 2>&1 node --env-file=.env tests\apply-task2-migration.mjs

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo Done.
type ScriptRanResult.txt
pause
