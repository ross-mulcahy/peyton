#!/bin/bash
# Provision a reserved public pool once on a dedicated coordinator.
set -euo pipefail
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
umask 022
[[ $EUID == 0 && -d /run/systemd/system && $(cat /opt/peyton/role) == coordinator && -x /usr/bin/caddy ]] || { echo "Use a dedicated coordinator with Caddy installed."; exit 1; }
conf=/etc/peyton-ingress
units=/etc/systemd/system
[[ ! -L $conf && $(stat -c '%U:%a' "$conf") == root:755 ]] || { echo "Expected a root-owned 755 configuration directory."; exit 1; }
for file in config.json token;do
  [[ -f $conf/$file && ! -L $conf/$file && $(stat -c '%U:%a' "$conf/$file") == root:600 ]] || { echo "Expected a root-owned 600 $file."; exit 1; }
done
cd /opt/peyton/current
exec 9>/run/peyton-ingress-install.lock
flock -n 9
if ! systemctl is-active --quiet peyton-proxy.service; then
  node -e '
    for (const port of [80,443]) require("node:net").createServer().on("error",()=>{
      console.error("Reserve TCP ports 80 and 443 for peyton-proxy before installing.");
      process.exitCode=1;
    }).listen(port, function(){this.close()});
  '
fi
tmp=$(mktemp -d)
trap 'rm -rf -- "$tmp"' EXIT
node scripts/proxmox/ingress.mjs setup >"$tmp/sites"
caddy validate --config "$conf/Caddyfile" --adapter caddyfile
cat >"$tmp/peyton-proxy.service" <<'UNIT'
[Unit]
After=network-online.target
Wants=network-online.target

[Service]
DynamicUser=yes
StateDirectory=peyton-proxy
StateDirectoryMode=0700
Environment=HOME=/var/lib/peyton-proxy
AmbientCapabilities=CAP_NET_BIND_SERVICE
CapabilityBoundingSet=CAP_NET_BIND_SERVICE
ExecStart=/usr/bin/caddy run --config /etc/peyton-ingress/Caddyfile --adapter caddyfile
Restart=on-failure
RestartSec=30
NoNewPrivileges=yes
ProtectHome=yes
PrivateTmp=yes
UMask=0077
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT
cat >"$tmp/peyton-ingress.service" <<'UNIT'
[Unit]
After=network-online.target peyton-proxy.service
Wants=network-online.target

[Service]
Type=oneshot
DynamicUser=yes
RuntimeDirectory=peyton-ingress
RuntimeDirectoryPreserve=yes
RuntimeDirectoryMode=0755
UMask=0022
LoadCredential=token:/etc/peyton-ingress/token
LoadCredential=owner:/etc/peyton-ingress/owner
LoadCredential=installed.json:/etc/peyton-ingress/installed.json
ExecStart=/usr/local/bin/node /opt/peyton/current/scripts/proxmox/ingress.mjs monitor
ProtectHome=yes
NoNewPrivileges=yes
PrivateTmp=yes
PrivateDevices=yes
LimitCORE=0
TimeoutStartSec=90
UNIT
cat >"$tmp/peyton-ingress.timer" <<'UNIT'
[Timer]
OnBootSec=15s
OnUnitInactiveSec=90s
AccuracySec=5s

[Install]
WantedBy=timers.target
UNIT
for unit in peyton-ingress.timer peyton-ingress.service peyton-proxy.service; do
  if [[ -e $units/$unit || -L $units/$unit ]];then
    [[ ! -L $units/$unit ]] && cmp -s "$tmp/$unit" "$units/$unit" || { echo "Refusing to replace $unit."; exit 1; }
  else
    install -m644 "$tmp/$unit" "$units/$unit"
  fi
done
while read -r name origin port capacity db;do
  PEYTON_SITE_POSTGRES="$db" PEYTON_MANAGED=1 bash scripts/proxmox/site.sh "$name" "$origin" auto "$port" "$capacity"
done <"$tmp/sites"
systemctl daemon-reload
systemctl enable --now peyton-proxy.service peyton-ingress.timer
systemctl start --no-block peyton-ingress.service
echo "Pool armed. Check journalctl -u peyton-ingress -u peyton-proxy for DNS and certificate readiness."
