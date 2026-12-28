#!/bin/bash
# Run interactively on the Mac, not on Vercel.
set -euo pipefail
umask 077
PATH="/opt/homebrew/opt/postgresql@18/bin:/opt/homebrew/bin:/usr/local/opt/postgresql@18/bin:/usr/local/bin:/usr/bin:/bin"
src=$(cd "$(dirname "$0")" && pwd)
config="$HOME/.config/famexpense-backup"
base="$HOME/FamExpenseBackups/automatic"
label="com.famexpense.backup"
plist="$HOME/Library/LaunchAgents/$label.plist"
for tool in pg_dump pg_restore age age-keygen python3; do
  command -v "$tool" >/dev/null || { echo "Missing $tool. Install with Homebrew: brew install postgresql@18 age"; exit 1; }
done
mkdir -p "$config" "$base" "$HOME/Library/LaunchAgents"
chmod 700 "$config" "$base"
if [[ ! -s "$config/identity.txt" ]]; then
  age-keygen -o "$config/identity.txt"
fi
age-keygen -y "$config/identity.txt" > "$config/recipient.txt"
chmod 600 "$config/identity.txt" "$config/recipient.txt"
# Prompt without echo; only direct Neon connection URLs are accepted.
python3 - "$config/pg_service.conf" <<'PY'
import getpass, os, sys, urllib.parse, tempfile
p=sys.argv[1]
url=getpass.getpass("Paste the DIRECT Neon PostgreSQL connection URL (input hidden): ").strip()
try:
    u=urllib.parse.urlsplit(url)
    host=u.hostname or ""
    if u.scheme not in ("postgres","postgresql") or not host.endswith(".neon.tech") or "-pooler." in host or not u.username or not u.password or not u.path.strip("/"):
        raise ValueError()
    fields={"host":host,"port":str(u.port or 5432),"user":urllib.parse.unquote(u.username),"password":urllib.parse.unquote(u.password),"dbname":urllib.parse.unquote(u.path[1:]),"sslmode":"verify-full","sslrootcert":"system"}
    if any("\n" in v or "\r" in v or "\x00" in v for v in fields.values()): raise ValueError()
except Exception:
    sys.exit("Invalid URL. Copy the direct (non-pooled) connection string from Neon.")
fd,temp=tempfile.mkstemp(dir=os.path.dirname(p))
try:
    with os.fdopen(fd,"w") as f: f.write("[famexpense]\n"+"".join(k+"="+v+"\n" for k,v in fields.items()))
    os.chmod(temp,0o600);os.replace(temp,p)
finally:
    if os.path.exists(temp):os.unlink(temp)
PY
install -m 700 "$src/backup-mac.sh" "$config/backup-mac.sh"
# Run successfully once before activating the daily task.
"$config/backup-mac.sh"
# Verify the new encrypted file can be decrypted, without writing plaintext.
backup="$base/famexpense-$(date +%Y-%m-%d).dump.age"
age --decrypt -i "$config/identity.txt" "$backup" >/dev/null
python3 - "$plist" "$config" "$base" "$label" <<'PY'
import os,plistlib,sys
p,config,base,label=sys.argv[1:]
obj={"Label":label,"ProgramArguments":["/bin/bash",config+"/backup-mac.sh"],"RunAtLoad":True,"StartCalendarInterval":{"Hour":9,"Minute":0},"StandardOutPath":base+"/backup.log","StandardErrorPath":base+"/backup-error.log"}
with open(p,"wb") as f: plistlib.dump(obj,f)
os.chmod(p,0o600)
PY
launchctl bootout "gui/$(id -u)/$label" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$plist"
printf '\nDaily backups configured for 9 AM (Mac local time), with a login retry.\n'
printf 'IMPORTANT: Copy %s/identity.txt to a separate secure offline location. Without it, encrypted backups cannot be restored. Never upload it or the database credentials.\n' "$config"
printf 'Backup directory: %s\n' "$base"
