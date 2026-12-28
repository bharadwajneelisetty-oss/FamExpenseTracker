#!/bin/bash
# Restore to a NEW EMPTY database only. Never replaces the live database.
set -euo pipefail
umask 077
PATH="/opt/homebrew/opt/postgresql@17/bin:/opt/homebrew/bin:/usr/local/opt/postgresql@17/bin:/usr/local/bin:/usr/bin:/bin"
config="$HOME/.config/famexpense-backup"
backup="${1:-}"
if [[ ! -f "$backup" ]]; then echo "Usage: restore-backup-mac.sh /path/to/backup.dump.age"; exit 1; fi
for tool in psql pg_restore age python3; do command -v "$tool" >/dev/null || { echo "Missing $tool"; exit 1; }; done
test -r "$config/identity.txt"
test -r "$config/pg_service.conf"
target=$(mktemp)
trap 'rm -f "$target"' EXIT
python3 - "$target" "$config/pg_service.conf" <<'PY'
import configparser,getpass,sys,urllib.parse
source=configparser.ConfigParser(interpolation=None);source.read(sys.argv[2])
try:
    u=urllib.parse.urlsplit(getpass.getpass("Paste the DIRECT URL for a NEW EMPTY Neon database: ").strip())
    host=u.hostname or ""
    if u.scheme not in ("postgres","postgresql") or not host.endswith(".neon.tech") or "-pooler." in host or not u.username or not u.password or not u.path.strip("/"):raise ValueError()
    fields={"host":host,"port":str(u.port or 5432),"user":urllib.parse.unquote(u.username),"password":urllib.parse.unquote(u.password),"dbname":urllib.parse.unquote(u.path[1:]),"sslmode":"verify-full","sslrootcert":"system"}
    if any("\n" in v or "\r" in v or "\x00" in v for v in fields.values()):raise ValueError()
    if host==source["famexpense"]["host"] and fields["dbname"]==source["famexpense"]["dbname"]:sys.exit("Refusing to restore into the configured live database.")
except Exception:
    sys.exit("Invalid target URL. Use a new non-pooled Neon database.")
with open(sys.argv[1],"w") as f:f.write("[restore]\n"+"".join(k+"="+v+"\n" for k,v in fields.items()))
PY
export PGSERVICEFILE="$target"
export PGCONNECT_TIMEOUT=15
count=$(psql -X -At --dbname='service=restore' -v ON_ERROR_STOP=1 -c "SELECT COUNT(*) FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname NOT IN ('pg_catalog','information_schema') AND n.nspname NOT LIKE 'pg_%' AND c.relkind IN ('r','p','v','m','S','f')")
[[ "$count" == "0" ]] || { echo "Target is not empty. No changes made."; exit 1; }
read -r -p "This restores private financial records into the selected empty database. Type RESTORE to continue: " confirm
[[ "$confirm" == RESTORE ]] || { echo "Cancelled."; exit 0; }
# Check authenticated decryption before touching the target; never write a plaintext dump.
age -d -i "$config/identity.txt" "$backup" >/dev/null
age -d -i "$config/identity.txt" "$backup" | pg_restore --dbname='service=restore' --single-transaction --exit-on-error --no-owner --no-acl
echo "Restore complete. Verify record counts in the NEW database before changing any deployment settings."
