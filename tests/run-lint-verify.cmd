@echo off
REM ============================================================
REM  Lint cleanup verification - typecheck + lint
REM  Writes all output to ScriptRanResult.txt
REM ============================================================
cd /d e:\Shopify\price-polish-tool

> ScriptRanResult.txt echo --- clearing eslint cache ---
>> ScriptRanResult.txt 2>&1 rmdir /s /q "node_modules\.cache\eslint"

>> ScriptRanResult.txt echo --- yarn run typecheck ---
>> ScriptRanResult.txt 2>&1 yarn run typecheck

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- yarn run lint ---
>> ScriptRanResult.txt 2>&1 yarn run lint

>> ScriptRanResult.txt echo.
echo Done. See ScriptRanResult.txt
type ScriptRanResult.txt
pause
