@echo off
rem Launch Microsoft Edge (Default profile) with remote debugging enabled on port 9333
rem so Career-Ops attaches directly to your visible Edge window and uploads PDFs automatically.
set "EDGE_EXE=C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE_EXE%" set "EDGE_EXE=C:\Program Files\Microsoft\Edge\Application\msedge.exe"
if not exist "%EDGE_EXE%" (
    echo Microsoft Edge executable not found.
    exit /b 1
)
start "" "%EDGE_EXE%" --remote-debugging-port=9333 --user-data-dir="%LOCALAPPDATA%\Microsoft\Edge\User Data" --profile-directory="Default"
echo Microsoft Edge (MANASH - Default profile) launched with CDP on http://127.0.0.1:9333
