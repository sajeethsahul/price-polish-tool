@echo off
REM ============================================================
REM  STAGE 0 neutrality proof: typecheck + full suite (Scenarios 1-8)
REM  All raw output -> ScriptRanResult.txt
REM  Rewritten defensively: markers between steps, call for both
REM  commands, explicit exit-code capture, console progress lines.
REM ============================================================
cd /d e:\Shopify\price-polish-tool

echo [STEP 1] typecheck starting...
> ScriptRanResult.txt echo ===== STAGE 0 NEUTRALITY: typecheck =====
call npx tsc --noEmit --pretty false >> ScriptRanResult.txt 2>&1
set TSC_EXIT=%ERRORLEVEL%
echo [STEP 1] typecheck finished with exit code %TSC_EXIT%
>> ScriptRanResult.txt echo [typecheck exit code: %TSC_EXIT%]

echo [STEP 2] regression suite starting...
>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo ===== STAGE 0 NEUTRALITY: full regression suite =====
call node --env-file=.env tests\revert-regression.test.mjs >> ScriptRanResult.txt 2>&1
set SUITE_EXIT=%ERRORLEVEL%
echo [STEP 2] suite finished with exit code %SUITE_EXIT%
>> ScriptRanResult.txt echo [suite exit code: %SUITE_EXIT%]

echo [DONE] results are in ScriptRanResult.txt
echo.
echo ===== SUMMARY =====
echo typecheck exit: %TSC_EXIT%
echo suite exit:     %SUITE_EXIT%
echo ===================
type ScriptRanResult.txt
pause
