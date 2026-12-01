#!/bin/sh
: <<'BATCH'
@echo off
rem Codex runs a hook with cmd.exe /C on Windows and with sh -lc elsewhere,
rem so this one file is both: the block above is a no-op shell heredoc, and
rem the shell half below is skipped as unknown batch commands.
rem Runtime order: COMPACTION_BREAKER_BUN, magpie's own Bun, bun.exe, node.exe.
setlocal
set "EXE=%~dp0codex-precompact.mjs"
if /I "%COMPACTION_BREAKER_EVENT%"=="sessionstart" set "EXE=%~dp0codex-sessionstart.mjs"
if /I "%COMPACTION_BREAKER_EVENT%"=="promptsubmit" set "EXE=%~dp0codex-promptsubmit.mjs"
set "RT="

if defined COMPACTION_BREAKER_BUN if exist "%COMPACTION_BREAKER_BUN%" set "RT=%COMPACTION_BREAKER_BUN%"
if defined RT goto run

rem magpie keeps its Bun where its cache points: $XDG_CACHE_HOME/magpie or
rem ~/.cache/magpie, on Windows too. A musl Linux nests one level deeper.
set "CACHE=%USERPROFILE%\.cache\magpie"
if defined XDG_CACHE_HOME set "CACHE=%XDG_CACHE_HOME%\magpie"
call :pick "%CACHE%\bun"
if defined RT goto run
call :pick "%CACHE%\bun\musl"
if defined RT goto run

for %%p in (bun.exe) do if not defined RT set "RT=%%~$PATH:p"
for %%p in (node.exe) do if not defined RT set "RT=%%~$PATH:p"

:run
if not defined RT goto none
"%RT%" "%EXE%"
if errorlevel 1 echo {"continue":true}
exit /b 0

:none
echo {"continue":true}
exit /b 0

:pick
rem %1 is a bun root holding state.json and one directory per version.
set "ROOT=%~1"
set "CUR="
if not exist "%ROOT%\" exit /b 0
if exist "%ROOT%\state.json" for /f "tokens=2 delims=:" %%a in ('findstr /c:"\"current\"" "%ROOT%\state.json" 2^>nul') do if not defined CUR set "CUR=%%a"
if defined CUR call :useCurrent
if defined RT exit /b 0
for /f "delims=" %%d in ('dir /b /ad /o-d "%ROOT%" 2^>nul') do if not defined RT call :useVersion "%%d"
exit /b 0

:useCurrent
rem CUR is the raw value after the colon: quotes, comma, brace, padding.
set "VER=%CUR%"
set "VER=%VER:"=%"
set "VER=%VER:,=%"
set "VER=%VER:}=%"
for /f "tokens=* delims= " %%a in ("%VER%") do set "VER=%%a"
if not exist "%ROOT%\%VER%\magpie-bun.exe" exit /b 0
set "RT=%ROOT%\%VER%\magpie-bun.exe"
exit /b 0

:useVersion
set "VER=%~1"
if not defined VER exit /b 0
if not exist "%ROOT%\%VER%\magpie-bun.exe" exit /b 0
set "RT=%ROOT%\%VER%\magpie-bun.exe"
exit /b 0
BATCH

# POSIX half. The batch block above is an empty heredoc here.
# Runtime order: COMPACTION_BREAKER_BUN, magpie's own Bun (the one it
# downloaded to run plugins), bun on PATH, node on PATH, allow compaction.
set -u
case ${COMPACTION_BREAKER_EVENT:-precompact} in
  sessionstart) script_name=codex-sessionstart.mjs ;;
  promptsubmit) script_name=codex-promptsubmit.mjs ;;
  *) script_name=codex-precompact.mjs ;;
esac

case $0 in
  */*) script=$0 ;;
  *) script=$(command -v "$0" 2>/dev/null) || script=$0 ;;
esac
dir=${script%/*}
[ "$dir" = "$script" ] && dir=.

runtime=

if [ -n "${COMPACTION_BREAKER_BUN:-}" ] && [ -x "$COMPACTION_BREAKER_BUN" ]; then
  runtime=$COMPACTION_BREAKER_BUN
fi

if [ -z "$runtime" ]; then
  for cache in "${XDG_CACHE_HOME:-$HOME/.cache}/magpie" "$HOME/.cache/magpie"; do
    # A musl Linux keeps its Buns under bun/musl; elsewhere they sit in bun.
    for root in "$cache/bun" "$cache/bun/musl"; do
      [ -d "$root" ] || continue
      current=
      if [ -f "$root/state.json" ]; then
        while IFS= read -r line; do
          case $line in
            *'"current"'*)
              current=${line#*\"current\"}
              current=${current#*:}
              current=${current#*\"}
              current=${current%%\"*}
              break
              ;;
          esac
        done <"$root/state.json"
      fi
      if [ -n "$current" ] && [ -x "$root/$current/magpie-bun" ]; then
        runtime=$root/$current/magpie-bun
      else
        for exe in "$root"/*/magpie-bun; do
          [ -x "$exe" ] || continue
          if [ -z "$runtime" ] || [ "$exe" -nt "$runtime" ]; then
            runtime=$exe
          fi
        done
      fi
      [ -n "$runtime" ] && break
    done
    [ -n "$runtime" ] && break
  done
fi

if [ -z "$runtime" ]; then
  if command -v bun >/dev/null 2>&1; then
    runtime=bun
  elif command -v node >/dev/null 2>&1; then
    runtime=node
  else
    printf '%s\n' '{"continue":true}'
    exit 0
  fi
fi

out=$("$runtime" "$dir/$script_name" 2>/dev/null)
if [ -n "$out" ]; then
  printf '%s\n' "$out"
else
  printf '%s\n' '{"continue":true}'
fi
exit 0
