@echo off
setlocal
cd /d "%~dp0"
where node >nul 2>nul || (echo Install Node.js 22 or 24 from https://nodejs.org/ and retry. & pause & exit /b 1)
node tools/demo.mjs --open
if errorlevel 1 pause
