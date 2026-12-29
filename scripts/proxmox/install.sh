#!/bin/bash
# Run from a trusted release archive on a dedicated Debian VM.
set -euo pipefail
umask 022
export PATH=/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
[[ $EUID == 0 && $(cat /etc/debian_version) == 13* && -d /run/systemd/system ]] || { echo "Use root in a Debian 13 systemd guest."; exit 1; }
case "${1:-}" in
  coordinator|worker) role=$1 ;;
  *) echo 'Usage: bash scripts/proxmox/install.sh coordinator|worker [upgrade]'; exit 2 ;;
esac
cd "$(dirname "$0")/../.."
home=/var/lib/peyton-home
state=/var/lib/peyton
base=/opt/peyton
if [[ ${2:-} == upgrade ]]; then
  [[ $(cat "$base/role") == "$role" && -L $base/current ]] || exit 1
  if [[ $role == coordinator ]]; then
    [[ $(systemctl show -p ActiveState --value peyton) == inactive && -f $state/.initialized && -s $state/data/peyton.sqlite ]] || { echo "Back up and stop the coordinator before upgrading."; exit 1; }
  fi
else
  [[ $# == 1 && ! -e $state && ! -e $home && ! -e $base/current && ! -e /etc/systemd/system/peyton.service ]] && ! id peyton >/dev/null 2>&1 || { echo "Refusing to overwrite an existing account, installation or state."; exit 1; }
fi
bash scripts/proxmox/tools.sh
release=$(node scripts/proxmox/package.mjs verify)
[[ $release =~ ^[0-9]+-[a-f0-9]{12}$ ]]
target="$base/releases/$release"
mkdir -p "$base/releases"
mkdir "$target"
cp -R package.json package-lock.json server.mjs build-info.json lib public scripts skills "$target/"
cd "$target"
[[ ! -L server.mjs && -z $(find . -type l -print -quit) ]]
chmod -R u=rwX,go=rX .
[[ $(node scripts/proxmox/package.mjs verify) == "$release" ]]
npm ci --ignore-scripts --omit=dev --no-fund --no-audit
if [[ ${2:-} != upgrade ]]; then
  useradd --system --user-group --home-dir "$home" --shell /bin/bash peyton
  install -d -o peyton -g peyton -m 700 "$home"
  if [[ $role == coordinator ]]; then
    install -d -o peyton -g peyton -m 700 "$state"
    runuser -u peyton -- node scripts/proxmox/init.mjs
  fi
  echo "$role" >"$base/role"
fi
ln -s "$target" "$base/next"
mv -Tf "$base/next" "$base/current"
if [[ $role == coordinator ]]; then
cat >/etc/systemd/system/peyton.service <<'UNIT'
[Unit]
Description=Peyton autonomous development coordinator
After=network-online.target
Wants=network-online.target
RequiresMountsFor=/var/lib/peyton /var/lib/peyton-home

[Service]
Type=notify
NotifyAccess=main
TimeoutStartSec=3min
WatchdogSec=3min
WatchdogSignal=SIGTERM
TimeoutAbortSec=45s
KillMode=control-group
User=peyton
Group=peyton
WorkingDirectory=/opt/peyton/current
ExecStartPre=/usr/bin/env -u NOTIFY_SOCKET -u WATCHDOG_PID -u WATCHDOG_USEC /usr/local/bin/node scripts/proxmox/preflight.mjs
ExecStart=/bin/bash scripts/proxmox/coordinator.sh
Environment=HOME=/var/lib/peyton-home PORT=4311 PATH=/usr/local/bin:/usr/bin:/bin
EnvironmentFile=-/etc/peyton.env
# Recover after unexpected clean exits too. An explicit systemctl stop
# remains stopped. Allow a missing volume time to return between attempts.
Restart=always
RestartSec=15
RestartSteps=4
RestartMaxDelaySec=5min
TimeoutStopSec=45
UMask=0077
NoNewPrivileges=yes
ProtectSystem=strict
ProtectHome=yes
ReadWritePaths=/var/lib/peyton /var/lib/peyton-home
PrivateTmp=yes
# Bubblewrap needs a fresh procfs inside its own PID namespace.
ReadOnlyPaths=/sys
ProtectKernelModules=yes
ProtectControlGroups=yes
TasksMax=2048
LimitCORE=0

[Install]
WantedBy=multi-user.target
UNIT
  systemctl daemon-reload
  systemctl enable --now peyton
  for i in {1..30}; do
    if node -e 'fetch("http://127.0.0.1:4311/api/build").then(r=>r.json()).then(b=>process.exit(b.sourceSha256===require("./build-info.json").sourceSha256?0:1))' 2>/dev/null && systemctl is-active --quiet peyton;then
      echo "Peyton $release ready on 127.0.0.1:4311"
      exit 0
    fi
    sleep 1
  done
  echo "Service did not pass startup checks. Inspect journalctl -u peyton."
  exit 1
fi
echo "Peyton SSH worker $release installed"
