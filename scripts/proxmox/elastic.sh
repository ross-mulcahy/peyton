#!/bin/bash
# Optional broker. Give only this service access to the power token.
set -euo pipefail
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 022
[[ $EUID == 0 && $(cat /opt/peyton/role) == coordinator ]]
base=/etc/peyton-elastic
[[ ! -L "$base" && $(stat -c '%u:%a' "$base") == 0:700 ]]
for file in workers.json ca.pem token; do
  [[ -s "$base/$file" && -f "$base/$file" && ! -L "$base/$file" && $(stat -c '%u:%a' "$base/$file") == 0:600 ]]
done
unit=/etc/systemd/system/peyton-elastic.service
if [[ ! -e $unit ]]; then
  [[ ! -L $unit && ! -e /var/lib/peyton-elastic && ! -e /run/peyton-elastic ]]
  useradd --system --user-group --no-create-home --shell /usr/sbin/nologin peyton-elastic
else
  [[ ! -L $unit && $(stat -c '%u' "$unit") == 0 ]]
  grep -qx 'Description=Peyton private worker power broker' "$unit"
  [[ $(id -u peyton-elastic) != 0 && $(systemctl show -p ActiveState --value peyton-elastic) == inactive ]]
fi
cat >"$unit" <<'UNIT'
[Unit]
Description=Peyton private worker power broker
After=network-online.target
Wants=network-online.target
Before=peyton.service

[Service]
User=peyton-elastic
Group=peyton
RuntimeDirectory=peyton-elastic
RuntimeDirectoryMode=0750
StateDirectory=peyton-elastic
StateDirectoryMode=0700
LoadCredential=workers:/etc/peyton-elastic/workers.json
LoadCredential=ca:/etc/peyton-elastic/ca.pem
LoadCredential=token:/etc/peyton-elastic/token
WorkingDirectory=/opt/peyton/current
ExecStart=/usr/local/bin/node scripts/proxmox/elastic.mjs
Restart=on-failure
RestartSec=10
UMask=0007
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
PrivateTmp=yes
PrivateDevices=yes
InaccessiblePaths=/var/lib/peyton /var/lib/peyton-home -/var/lib/peyton-sites
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now peyton-elastic
for attempt in {1..20};do
  if [[ -S /run/peyton-elastic/worker.sock ]] && systemctl is-active --quiet peyton-elastic;then
    echo 'Power broker ready. Configure the coordinator aliases and PEYTON_ELASTIC=1.'
    exit 0
  fi
  sleep 1
done
echo 'Power broker did not start. Check journalctl -u peyton-elastic.' >&2
exit 1
