@echo off
REM ============================================================
REM  Regression test runner for the revert / ownership work (run OUTSIDE the IDE session)
REM  Scenarios S1-S8 (ownership + hotfix), S9b (price-write allowlist guard),
REM  S10-S15 (worker expiry + interleaving + in-flight publish).
REM  Writes all output to ScriptRanResult.txt in the project root.
REM
REM  No expected failures: every check must PASS and the exit code must be 0.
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

echo --- Running revert regression test S1-S8, S9b, S10-S15 (uses DATABASE_URL from .env) --- >> ScriptRanResult.txt
echo --- After Change 001 there are NO expected failures. Any FAIL is a regression. --- >> ScriptRanResult.txt
echo --- Expected: all checks PASS and exit code 0. --- >> ScriptRanResult.txt
echo. >> ScriptRanResult.txt

node --env-file=.env tests\revert-regression.test.mjs >> ScriptRanResult.txt 2>&1

echo. >> ScriptRanResult.txt
echo --- exit code: %ERRORLEVEL% --- >> ScriptRanResult.txt
echo Done. Results are in ScriptRanResult.txt
type ScriptRanResult.txt
pause
