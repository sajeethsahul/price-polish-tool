@echo off
REM ============================================================
REM  Task 1-3 regression test runner (run OUTSIDE the IDE session)
REM  Scenarios S1-S8 (ownership + hotfix) and S9-S14
REM  (retry-failed route + worker expiry + interleaving).
REM  Writes all output to ScriptRanResult.txt in the project root.
REM
REM  S9 and S14 are EXPECTED TO FAIL until the Stage 5 fix lands.
REM ============================================================
cd /d e:\Shopify\price-polish-tool

echo Collecting environment info... > ScriptRanResult.txt
echo. >> ScriptRanResult.txt
node --version >> ScriptRanResult.txt 2>&1
echo. >> ScriptRanResult.txt
echo --- Syntax gate (plain-JS parse of the test file) --- >> ScriptRanResult.txt
node tests\check-test-syntax.mjs >> ScriptRanResult.txt 2>&1
if errorlevel 1 (
  echo. >> ScriptRanResult.txt
  echo ABORTED: syntax gate failed - no test run attempted. >> ScriptRanResult.txt
  echo Done. Results are in ScriptRanResult.txt
  type ScriptRanResult.txt
  pause
  exit /b 1
)

echo --- Running revert regression test S1-S15 (uses DATABASE_URL from .env) --- >> ScriptRanResult.txt
echo --- NOTE: S9-control, S14-latest-owner-wins and S15-live-price-guard-required --- >> ScriptRanResult.txt
echo --- are expected to FAIL pre-fix (Stage 3/4 evidence) --- >> ScriptRanResult.txt
echo. >> ScriptRanResult.txt

node --env-file=.env tests\revert-regression.test.mjs >> ScriptRanResult.txt 2>&1

echo. >> ScriptRanResult.txt
echo --- exit code: %ERRORLEVEL% --- >> ScriptRanResult.txt
echo Done. Results are in ScriptRanResult.txt
type ScriptRanResult.txt
pause
