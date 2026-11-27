@echo off
"%~dp0runtime\node.exe" "%~dp0app\standalone.js" %*
exit /b %errorlevel%
