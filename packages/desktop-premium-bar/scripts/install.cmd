@echo off
rem Installs the app for the current user. See install.ps1.
rem PowerShell is named by its full path: cmd looks for a bare name in the current folder before PATH.
"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe" -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "%~dp0install.ps1"
