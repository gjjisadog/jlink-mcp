@echo off
"%~dp0runtime\node.exe" "%~dp0start.cjs" %*
exit /b %errorlevel%
