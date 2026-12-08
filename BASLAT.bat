@echo off
cd /d "%~dp0"
where node >nul 2>nul || (echo Node.js yuklu degil! https://nodejs.org adresinden LTS surumunu kur. & pause & exit /b)
if not exist node_modules (echo Ilk kurulum yapiliyor... & call npm install)
start "" http://localhost:3000
node server.js
pause
