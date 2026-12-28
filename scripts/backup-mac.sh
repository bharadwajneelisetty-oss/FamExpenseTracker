#!/bin/bash
# Local encrypted PostgreSQL backup. No credentials or plaintext backups in Git.
set -euo pipefail
umask 077
PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/opt/postgresql@17/bin:/usr/local/bin:/usr/bin:/bin"
base="$HOME/FamExpenseBackups/automatic"
config="$HOME/.config/famexpense-backup"
mkdir -p "$base"
chmod 700 "$base"
export PGSERVICEFILE="$config/pg_service.conf"
export PGCONNECT_TIMEOUT=15
test -r "$PGSERVICEFILE"
test -r "$config/recipient.txt"
stamp=$(date +%Y-%m-%d)
output="$base/famexpense-$stamp.dump.age"
# One complete backup per day, including login-triggered retries.
if [[ -s "$output" ]]; then
  printf 'Backup already exists for %s\n' "$stamp"
  exit 0
fi
lock="$base/.backup-lock"
if ! mkdir "$lock" 2>/dev/null; then
  printf 'Backup already running or stale lock: %s\n' "$lock" >&2
  exit 1
fi
tmp=""
cleanup(){ [[ -z "$tmp" ]] || rm -f "$tmp"; rmdir "$lock" 2>/dev/null || true; }
trap cleanup EXIT
trap 'exit 1' HUP INT TERM
tmp=$(mktemp "$base/.backup.XXXXXX")
# Pipe directly from pg_dump into age: no plaintext database dump on disk.
# No secret URI is included in the process arguments.
pg_dump --dbname='service=famexpense' --format=custom --no-owner --no-acl | age -R "$config/recipient.txt" > "$tmp"
test -s "$tmp"
mv -f "$tmp" "$output"
tmp=""
printf 'Encrypted backup created: %s\n' "$output"
# Only remove old encrypted backup files after a successful new backup.
find "$base" -maxdepth 1 -type f -name 'famexpense-????-??-??.dump.age' -mtime +30 -delete
