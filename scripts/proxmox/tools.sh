#!/bin/bash
# Called by install.sh on a dedicated Debian guest.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y --no-install-recommends git python3 curl ca-certificates xz-utils openssh-client bubblewrap chromium chromium-sandbox fonts-liberation
version=26.13.1
leaks=8.30.1
case $(dpkg --print-architecture) in
  amd64) arch=x64
    nodehash=5c063e46bab0fbc1c17cc445d7ff129cbdcd0471be6ed83b6ab864f8143bc864
    leakhash=551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb ;;
  arm64) arch=arm64
    nodehash=89e1853138db51e8b82d3e98ba9c0d3f2956a28e5e55ea1b7e12d25aae92d5dd
    leakhash=e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080 ;;
  *) exit 1 ;;
esac
tools=/opt/peyton/tools
for tool in node npm codex gitleaks;do
  path=/usr/local/bin/$tool
  if [[ -e $path || -L $path ]]; then
    [[ $(readlink "$path") == "$tools/bin/$tool" ]] || { echo "Refusing to overwrite $path"; exit 1; }
  fi
done
mkdir -p "$tools"
temp=$(mktemp -d)
trap 'rm -rf -- "$temp"' EXIT
cd "$temp"
curl --fail --location --proto '=https' --retry 3 -o node.tar.xz "https://nodejs.org/dist/v$version/node-v$version-linux-$arch.tar.xz"
echo "$nodehash  node.tar.xz" | sha256sum --check
curl --fail --location --proto '=https' --retry 3 -o leaks.tar.gz "https://github.com/gitleaks/gitleaks/releases/download/v$leaks/gitleaks_${leaks}_linux_$arch.tar.gz"
echo "$leakhash  leaks.tar.gz" | sha256sum --check
tar -xJf node.tar.xz --no-same-owner --strip-components=1 -C "$tools"
tar -xzf leaks.tar.gz --no-same-owner -C "$tools/bin" gitleaks
export PATH="$tools/bin:/usr/bin:/bin"
npm install --prefix "$tools" --global --ignore-scripts --no-fund --no-audit @openai/codex@0.172.0
for tool in node npm codex gitleaks; do ln -sfn "$tools/bin/$tool" "/usr/local/bin/$tool"; done
node --version
codex --version
gitleaks version
