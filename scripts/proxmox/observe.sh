#!/bin/bash
# Install an opt-in, read-only snapshot timer on a dedicated coordinator.
set -euo pipefail
umask 022
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && $# == 1 && $1 =~ ^[a-z][a-z0-9-]{0,20}$ && $(cat /opt/peyton/role) == coordinator ]] || exit 1
name=$1
unit=peyton-observe-$name
base=/etc/$unit
target=/etc/systemd/system/$unit
cd /opt/peyton/current
[[ -f scripts/proxmox/observe.mjs && ! -L "$base" && $(stat -c '%u:%a' "$base") == 0:700 ]]
private_file() {
  [[ -f $1 && ! -L $1 && $(stat -c '%u:%a' "$1") == 0:600 ]]
}
private_file "$base/config.json"
cluster=$(node --input-type=module - "$base/config.json" <<'JS'
import {readFileSync} from 'node:fs';
import {observationPlan} from './lib/observations.mjs';
try {console.log(observationPlan(JSON.parse(readFileSync(process.argv[2],'utf8'))).cluster?'yes':'no');}
catch {console.error('Invalid observation configuration.');process.exit(1);}
JS
)
credentials=""
if [[ $cluster == yes ]];then
  private_file "$base/token"
  private_file "$base/ca.pem"
  credentials="LoadCredential=token:$base/token
LoadCredential=ca.pem:$base/ca.pem"
fi
for file in "$target.service" "$target.timer";do
  [[ ! -L "$file" && ( ! -e "$file" || $(head -1 "$file") == '# Peyton observation unit' ) ]] || exit 1
done
account=pyobserve-$name
if [[ ! -e "$target.service" ]];then
  [[ ! -e /run/$unit && ! -L /run/$unit ]]
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin "$account"
else
  [[ $(id -u "$account") != 0 && $(getent passwd "$account" | cut -d: -f7) == /usr/sbin/nologin ]]
  [[ $(systemctl show -p ActiveState --value "$unit") == inactive ]]
fi
cat >"$target.service" <<UNIT
# Peyton observation unit
[Unit]
Description=Read-only Peyton monitoring for $name

[Service]
Type=oneshot
User=$account
Group=peyton
LoadCredential=config.json:$base/config.json
$credentials
RuntimeDirectory=$unit
RuntimeDirectoryMode=0750
RuntimeDirectoryPreserve=yes
UMask=0027
WorkingDirectory=/opt/peyton/current
ExecStart=/usr/local/bin/node scripts/proxmox/observe.mjs
TimeoutStartSec=20
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
InaccessiblePaths=/var/lib/peyton /var/lib/peyton-home -/var/lib/peyton-sites -/etc/peyton-elastic -/run/peyton-elastic
RestrictAddressFamilies=AF_INET AF_INET6
LimitCORE=0
UNIT
cat >"$target.timer" <<UNIT
# Peyton observation unit
[Unit]
Description=Refresh Peyton monitoring for $name

[Timer]
OnBootSec=15s
OnUnitInactiveSec=45s
AccuracySec=3s

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now "$unit.timer"
systemctl start "$unit.service"
