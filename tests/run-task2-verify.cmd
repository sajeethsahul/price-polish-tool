@echo off
REM ============================================================
REM  Task 2 verification - typecheck + lint
REM  Writes all output to ScriptRanResult.txt
REM ============================================================
cd /d e:\Shopify\price-polish-tool

> ScriptRanResult.txt echo --- yarn run typecheck ---
>> ScriptRanResult.txt 2>&1 yarn run typecheck

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- yarn run lint ---
>> ScriptRanResult.txt 2>&1 yarn run lint

>> ScriptRanResult.txt echo.
>> ScriptRanResult.txt echo --- exit codes: see lines above for errors; empty output = clean ---
type ScriptRanResult.txt
pause
