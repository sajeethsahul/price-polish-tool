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
echo --- POST Stage 5a. EXPECTED FAILURES are S9 only (findings, not regressions): --- >> ScriptRanResult.txt
echo ---   S9-unrecorded-write (real defect), S9-retry-failed-response (format gap), --- >> ScriptRanResult.txt
echo ---   S9-retry-failed-route (POLICY-DEPENDENT, not a proven bug). --- >> ScriptRanResult.txt
echo --- EXPECTED PASS: S1-S8, S10-S15, and S9 harness checks --- >> ScriptRanResult.txt
echo ---   (S9-reached-handler, S9-no-unknown-queries, S9-control). --- >> ScriptRanResult.txt
echo. >> ScriptRanResult.txt

node --env-file=.env tests\revert-regression.test.mjs >> ScriptRanResult.txt 2>&1

echo. >> ScriptRanResult.txt
echo --- exit code: %ERRORLEVEL% --- >> ScriptRanResult.txt
echo Done. Results are in ScriptRanResult.txt
type ScriptRanResult.txt
pause
