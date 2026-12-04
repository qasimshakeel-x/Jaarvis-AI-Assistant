@echo off
title JARVIS - Add API Key
echo.
echo === JARVIS API key ko private .env me add karein ===
echo.
set /p prov=Provider naam (gemini / sensenova / groq / zai / openrouter / cloudflare ...):
if "%prov%"=="" goto :end
powershell -NoProfile -ExecutionPolicy Bypass -File "D:\jarvis-agent\add-key.ps1" "%prov%"
:end
echo.
pause
