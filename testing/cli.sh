#!/bin/bash
set -eu
client=$1
dir=$(mktemp -d)
trap 'rm -rf -- "$dir"' EXIT
export HOME="$dir"

# A fresh home stops connection attempts at sign-in, before desktop or network access.
expect_connection() {
  if "$client" "$@" </dev/null 2>"$dir/error"; then
    echo "Expected an immediate connection for: $*" >&2
    exit 1
  fi
  grep -Fq 'Cannot open ~/.codex/auth.json' "$dir/error"
}
expect_connection
expect_connection --mic
expect_connection --mic-target test
expect_connection hello

if "$client" --timeout 1 "" </dev/null 2>"$dir/error"; then exit 1; fi
grep -Fq '8192 UTF-8 bytes' "$dir/error"

printf '/mic-status\nexit\n' | "$client" --repl >"$dir/output" 2>"$dir/error"
grep -q 'Microphone inactive' "$dir/output"
if grep -Fq 'Cannot open ~/.codex/auth.json' "$dir/error"; then exit 1; fi

expect_repl_connection() {
  printf '/disconnect\nexit\n' | "$client" --repl "$@" 2>"$dir/error"
  test "$(grep -Fc 'Cannot open ~/.codex/auth.json' "$dir/error")" -eq 1
}
expect_repl_connection --mic
expect_repl_connection --mic-target test

test -s "$dir/.skydive-niri.sqlite3"

# Oversized text must not trigger sign-in or prevent the next REPL command.
printf '%08193d\n/mic-status\nexit\n' 0 | "$client" --repl >"$dir/output" 2>"$dir/error"
grep -q 'Microphone inactive' "$dir/output"
grep -Fq '8192 UTF-8 bytes' "$dir/error"
if grep -Fq 'Cannot open ~/.codex/auth.json' "$dir/error"; then exit 1; fi
