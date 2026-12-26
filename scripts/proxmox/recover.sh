#!/bin/bash
# Install an independent recovery timer for an existing loopback site.
set -euo pipefail
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 022
[[ $EUID == 0 && $# == 2 && $(cat /opt/peyton/role) == coordinator ]]
name=$1
port=$2
[[ $name =~ ^[a-z][a-z0-9-]{0,30}$ && $port =~ ^[1-9][0-9]{3,4}$ && $port -ge 1024 && $port -le 65535 && $port -ne 4311 ]]
site=/var/lib/peyton-sites/$name
[[ ! -L $site && $(stat -c '%U:%a' "$site") == peyton:700 && -f $site/site.sqlite ]]
unit=peyton-recover-$name
base=/etc/systemd/system
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
cat >"$work/$unit.service" <<UNIT
[Unit]
Description=Verify and recover Peyton site $name
After=peyton-site-$name.service
RequiresMountsFor=$site

[Service]
Type=oneshot
User=peyton
Group=peyton
WorkingDirectory=/opt/peyton/current
ExecStart=/usr/local/bin/node scripts/hosted-app.mjs recover $site $port
Environment=HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin
UMask=0077
TimeoutStartSec=90
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
IPAddressDeny=any
IPAddressAllow=localhost
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
InaccessiblePaths=/var/lib/peyton /var/lib/peyton-home -/run/peyton-elastic
ReadWritePaths=$site
LimitCORE=0
UNIT
cat >"$work/$unit.timer" <<UNIT
[Timer]
OnBootSec=45s
OnUnitInactiveSec=90s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
for file in "$unit.service" "$unit.timer";do
 if [[ -e "$base/$file" || -L "$base/$file" ]];then
   [[ ! -L "$base/$file" ]] && cmp -s "$work/$file" "$base/$file" || { echo "Refusing to overwrite $file";exit 1; }
 else
   install -m644 "$work/$file" "$base/$file"
 fi
done
systemctl daemon-reload
systemctl enable --now "$unit.timer"
