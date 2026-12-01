#!/bin/sh
: <<'BATCH'
@echo off
set "COMPACTION_BREAKER_EVENT=promptsubmit"
call "%~dp0codex-precompact.cmd"
exit /b %errorlevel%
BATCH

case $0 in
  */*) dir=${0%/*} ;;
  *) dir=. ;;
esac
COMPACTION_BREAKER_EVENT=promptsubmit exec "$dir/codex-precompact.cmd"
