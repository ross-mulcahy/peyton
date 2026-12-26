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
[[ $name =~ ^[a-z][a-z0-9-]{0,30}$ && ( $id == auto || $id =~ ^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$ ) ]] || { echo "Invalid site name or project UUID."; exit 2; }
[[ $port =~ ^[1-9][0-9]{3,4}$ && $port -ge 1024 && $port -le 65535 && $port -ne 4311 ]] || { echo "Use an unused non-privileged app port."; exit 2; }
cd /opt/peyton/current
base=/var/lib/peyton-sites
site=$base/$name
unit=peyton-site-$name
sync=peyton-sync-$name
units=/etc/systemd/system
for dest in "$site" "$units/$unit.service" "$units/$sync.service" "$units/$sync.timer"; do
  [[ ! -e $dest && ! -L $dest ]] || { echo "Refusing to overwrite $dest"; exit 1; }
done
if [[ ! -d $base ]]; then install -d -o peyton -g peyton -m 700 "$base"; fi
[[ ! -L $base && $(stat -c '%U:%a' "$base") == peyton:700 ]] || { echo "Expected a private site root."; exit 1; }
cli=/opt/peyton/current/scripts/hosted-app.mjs
runuser -u peyton -- node "$cli" init "$site" "$origin" "${5:-10000}"
runuser -u peyton -- node "$cli" sync "$site" "$id"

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
} >"$units/$unit.service"
{
common
cat <<UNIT
Type=oneshot
PrivateNetwork=yes
ReadWritePaths=$base/.bindings
ExecStart=/usr/local/bin/node $cli sync $site $id
UNIT
} >"$units/$sync.service"
cat >"$units/$sync.timer" <<UNIT
[Timer]
OnBootSec=45s
OnUnitInactiveSec=60s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
systemctl daemon-reload
systemctl enable --now "$unit.service" "$sync.timer"
echo "Installed $unit and $sync.timer for $origin. Point its TLS proxy to 127.0.0.1:$port."
