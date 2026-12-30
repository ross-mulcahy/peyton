#!/bin/bash
# Add or verify a recovery drill for an existing coordinator site.
set -euo pipefail
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 022
[[ $EUID == 0 && $# == 1 && $(cat /opt/peyton/role) == coordinator ]]
[[ -d /run/systemd/system && -f /opt/peyton/current/scripts/proxmox/site-backup.mjs ]]
name=$1
[[ $name =~ ^[a-z][a-z0-9-]{0,30}$ ]]
site=/var/lib/peyton-sites/$name
[[ $(realpath -e "$site") == "$site" && -d $site && $(stat -c '%U:%a' "$site") == peyton:700 && -f $site/site.sqlite && ! -L $site/site.sqlite ]]
base=/var/backups/peyton-sites
vault=$base/$name
unit=peyton-backup-$name
units=/etc/systemd/system
work=$(mktemp -d)
trap 'rm -rf -- "$work"' EXIT
if [[ ! -e /var/backups && ! -L /var/backups ]]; then install -d -o root -g root -m755 /var/backups; fi
[[ $(realpath -e /var/backups) == /var/backups ]]
if [[ ! -e $base && ! -L $base ]]; then install -d -o root -g root -m711 "$base"; fi
[[ -d $base && ! -L $base && $(stat -c '%U:%a' "$base") == root:711 ]]
if [[ ! -e $vault && ! -L $vault ]]; then install -d -o peyton -g peyton -m700 "$vault"; fi
[[ -d $vault && ! -L $vault && $(stat -c '%U:%a' "$vault") == peyton:700 ]]
runuser -u peyton -- test -w "$vault"
cat >"$work/$unit.service" <<UNIT
[Unit]
Description=Verify a portable backup of Peyton site $name
After=peyton-site-$name.service
RequiresMountsFor=$site $vault

[Service]
Type=oneshot
User=peyton
Group=peyton
WorkingDirectory=/opt/peyton/current
ExecStart=/usr/bin/flock -n $vault /usr/local/bin/node scripts/proxmox/site-backup.mjs $name
Environment=HOME=/tmp PATH=/usr/local/bin:/usr/bin:/bin
UMask=0077
TimeoutStartSec=15min
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
PrivateNetwork=yes
ProtectKernelTunables=yes
ProtectKernelModules=yes
ProtectControlGroups=yes
InaccessiblePaths=/var/lib/peyton /var/lib/peyton-home -/run/peyton-elastic
ReadWritePaths=$site $vault
LimitCORE=0
UNIT
cat >"$work/$unit.timer" <<UNIT
[Timer]
OnCalendar=hourly
Persistent=yes
RandomizedDelaySec=300
OnBootSec=2min

[Install]
WantedBy=timers.target
UNIT
for file in "$unit.service" "$unit.timer"; do
  if [[ -e "$units/$file" || -L "$units/$file" ]]; then
    [[ -f "$units/$file" && ! -L "$units/$file" ]] && cmp -s "$work/$file" "$units/$file" || { echo "Refusing to overwrite $file"; exit 1; }
  else
    install -m644 "$work/$file" "$units/$file"
  fi
done
systemctl daemon-reload
systemctl enable --now "$unit.timer"
