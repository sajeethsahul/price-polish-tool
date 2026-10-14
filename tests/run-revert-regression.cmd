@echo off
REM ============================================================
REM  Task 1 regression test runner (run OUTSIDE the IDE session)
REM  Writes all output to ScriptRanResult.txt in the project root
REM ============================================================
cd /d e:\Shopify\price-polish-tool

echo Collecting environment info... > ScriptRanResult.txt
echo. >> ScriptRanResult.txt
node --version >> ScriptRanResult.txt 2>&1
echo. >> ScriptRanResult.txt
echo --- Running revert regression test (uses DATABASE_URL from .env) --- >> ScriptRanResult.txt
echo. >> ScriptRanResult.txt

node --env-file=.env tests\revert-regression.test.mjs >> ScriptRanResult.txt 2>&1

echo. >> ScriptRanResult.txt
echo --- exit code: %ERRORLEVEL% --- >> ScriptRanResult.txt
echo Done. Results are in ScriptRanResult.txt
type ScriptRanResult.txt
pause
