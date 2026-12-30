#!/bin/bash
# Add one explicitly selected Personal web project to a Debian coordinator.
set -euo pipefail
umask 022
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && -d /run/systemd/system && $(cat /opt/peyton/role) == coordinator ]] || { echo "Use root on the installed coordinator."; exit 1; }
[[ $# == 4 || $# == 5 ]] || { echo "Usage: site.sh NAME HTTPS_ORIGIN PROJECT_ID_OR_AUTO PORT [CAPACITY]"; exit 2; }
name=$1
origin=$2
id=$3
port=$4
db=${PEYTON_SITE_POSTGRES:-}
managed=${PEYTON_MANAGED:-0}
capacity=${5:-10000}
[[ -z $db || $db =~ ^peyton_[a-z][a-z0-9_]{0,54}$ ]] || { echo "Invalid PostgreSQL database name."; exit 2; }
[[ $capacity =~ ^[1-9][0-9]{3,5}$ && $capacity -ge 1024 && $capacity -le 100000 ]] || { echo "Invalid record limit."; exit 2; }
[[ $name =~ ^[a-z][a-z0-9-]{0,30}$ && ( $id == auto || $id =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ) ]] || { echo "Invalid site name or project UUID."; exit 2; }
[[ $port =~ ^[1-9][0-9]{3,4}$ && $port -ge 1024 && $port -le 65535 && $port -ne 4311 ]] || { echo "Use an unused non-privileged app port."; exit 2; }
cd /opt/peyton/current
base=/var/lib/peyton-sites
site=$base/$name
unit=peyton-site-$name
sync=peyton-sync-$name
units=/etc/systemd/system
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
if [[ $managed == 1 ]]; then
  [[ $name =~ ^peyton-ingress-[1-8]$ && $id == auto ]] || exit 2
  reservation=/etc/peyton-ingress/$name
  printf '%s\n' "$name" "$origin" "$port" "$capacity" "$db" >"$tmp/identity"
elif [[ $name == peyton-ingress-* ]];then
  echo "Reserved ingress name."
  exit 2
fi
if [[ $managed == 1 && -f $reservation ]]; then
  cmp -s "$tmp/identity" "$reservation" || { echo "Changed pool identity."; exit 1; }
else
  for dest in "$site" "$units/$unit.service" "$units/$sync.service" "$units/$sync.timer" "$units/peyton-backup-$name.timer" "$units/peyton-backup-$name.service" "/var/backups/peyton-sites/$name"; do
    [[ ! -e $dest && ! -L $dest ]] || { echo "Refusing to overwrite $dest"; exit 1; }
  done
  node -e "require('node:net').createServer().listen(Number(process.argv[1]),'127.0.0.1',function(){this.close()})" "$port"
  if [[ $managed == 1 ]]; then install -m600 "$tmp/identity" "$reservation";fi
fi
if [[ ! -d $base ]]; then install -d -o peyton -g peyton -m 700 "$base"; fi
[[ ! -L $base && $(stat -c '%U:%a' "$base") == peyton:700 ]] || { echo "Expected a private site root."; exit 1; }
cli=/opt/peyton/current/scripts/hosted-app.mjs
app() { runuser -u peyton -- node "$cli" "$1" "$site" "${@:2}"; }
if [[ -d $site && $managed == 1 ]];then
  app status | node -e '
    const s=JSON.parse(require("fs").readFileSync(0));
    const [origin,capacity,db]=process.argv.slice(1);
    if(s.origin!==origin||s.capacity!==Number(capacity)||(s.postgres&&s.postgres!==db)||(s.binding&&s.binding.mode!=="auto"))process.exit(1);
    console.log(s.postgres||"");
  ' "$origin" "$capacity" "$db" >"$tmp/backend"
  if [[ -s $tmp/backend && $(cat "$tmp/backend") == "$db" ]]; then db=; fi
else
  app init "$origin" "$capacity"
fi
if [[ -n $db ]]; then app postgres "$db";fi
app sync "$id"

common() {
cat <<UNIT
[Unit]
After=peyton.service
RequiresMountsFor=$base

[Service]
User=peyton
Group=peyton
WorkingDirectory=/opt/peyton/current
Environment=HOME=/var/lib/peyton-home PATH=/usr/local/bin:/usr/bin:/bin
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
LimitCORE=0
ReadWritePaths=$site
UNIT
}
{
common
cat <<UNIT
InaccessiblePaths=/var/lib/peyton /var/lib/peyton-home
ExecStart=/usr/local/bin/node $cli serve $site $port
Restart=on-failure
RestartSec=10

[Install]
WantedBy=multi-user.target
UNIT
} >"$tmp/$unit.service"
{
common
cat <<UNIT
Type=oneshot
PrivateNetwork=yes
ReadWritePaths=$base/.bindings
ExecStart=/usr/local/bin/node $cli sync $site $id
UNIT
} >"$tmp/$sync.service"
cat >"$tmp/$sync.timer" <<UNIT
[Timer]
OnBootSec=45s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
for target in "$unit.service" "$sync.service" "$sync.timer";do
  if [[ -e $units/$target || -L $units/$target ]];then
    [[ $managed == 1 && ! -L $units/$target ]] && cmp -s "$tmp/$target" "$units/$target" || { echo "Refusing to overwrite $target.";exit 1; }
  else
    install -m644 "$tmp/$target" "$units/$target"
  fi
done
systemctl daemon-reload
systemctl enable --now "$unit.service" "$sync.timer"
bash scripts/proxmox/recover.sh "$name" "$port"
bash scripts/proxmox/site-backup.sh "$name"
echo "Installed $unit and $sync.timer for $origin on 127.0.0.1:$port."
