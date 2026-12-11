@echo off
REM LiveDocs: runs the tests and benchmarks, writes everything to check_output.txt
cd /d "%~dp0"
set "LOG=%~dp0check_output.txt"
echo === LiveDocs checks %date% %time% === > "%LOG%"
set "ACT="
for %%P in ("%USERPROFILE%\anaconda3" "%USERPROFILE%\miniconda3" "C:\ProgramData\anaconda3" "C:\ProgramData\miniconda3" "%LOCALAPPDATA%\anaconda3" "%LOCALAPPDATA%\miniconda3") do if not defined ACT if exist "%%~P\Scripts\activate.bat" set "ACT=%%~P\Scripts\activate.bat"
if defined ACT (call "%ACT%" servellm) else (call conda activate servellm)
where node >> "%LOG%" 2>&1 || (echo Node.js not found. Run: conda install -c conda-forge nodejs -y >> "%LOG%" & echo Node.js not found, see check_output.txt & exit /b 1)
node --version >> "%LOG%" 2>&1
echo === TESTS === >> "%LOG%"
call npm test >> "%LOG%" 2>&1
echo === EDITING TRACE === >> "%LOG%"
node bench/trace.js >> "%LOG%" 2>&1
echo === LOAD TEST === >> "%LOG%"
node bench/load.js >> "%LOG%" 2>&1
echo === DONE === >> "%LOG%"
echo Done. Results are in check_output.txt
