#!/usr/bin/env bash
set -euo pipefail

domain=${1:-}
if [[ $# != 1 || ! "$domain" =~ ^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+sick7\.tech$ ]]; then
  echo "Usage: deploy/setup.sh <subdomain>.sick7.tech" >&2
  exit 1
fi

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ "$(pwd -P)" != /srv/hp2080 || "$EUID" == 0 ]]; then
  echo "Run this as the checkout owner at /srv/hp2080 using a sudo-enabled account." >&2
  exit 1
fi

case "$(dpkg --print-architecture)" in
  amd64) arch=x64 ;;
  arm64) arch=arm64 ;;
  *) echo "Unsupported Node.js architecture." >&2; exit 1 ;;
esac

sudo apt-get update
sudo apt-get install -y build-essential ca-certificates caddy cron curl ffmpeg git openssl python3 xz-utils

tmp=$(mktemp -d)
trap 'rm -f -- "$tmp"/Caddyfile "$tmp"/node.sha256 "$tmp"/SHASUMS256.txt "$tmp"/node-v22.*-linux-*.tar.xz; rmdir -- "$tmp"' EXIT

curl -fsSLo "$tmp/SHASUMS256.txt" https://nodejs.org/dist/latest-v22.x/SHASUMS256.txt
archive=$(awk -v arch="$arch" '$2 ~ ("^node-v22\\.[0-9]+\\.[0-9]+-linux-" arch "\\.tar\\.xz$") { print $2; exit }' "$tmp/SHASUMS256.txt")
if [[ -z "$archive" ]]; then
  echo "Could not locate the Node.js 22 release for $arch." >&2
  exit 1
fi
release=${archive%%-linux-*}
curl -fsSLo "$tmp/$archive" "https://nodejs.org/dist/${release#node-}/$archive"
awk -v archive="$archive" '$2 == archive { print }' "$tmp/SHASUMS256.txt" > "$tmp/node.sha256"
(cd "$tmp" && sha256sum --check node.sha256)

sudo install -d -m 755 /opt/hp2080
sudo tar -xJf "$tmp/$archive" --no-same-owner -C /opt/hp2080
sudo ln -sfn -- "/opt/hp2080/${archive%.tar.xz}" /opt/hp2080/node
export PATH="/opt/hp2080/node/bin:/opt/hp2080/tooling/bin:$PATH"
pnpm_version=$(node -p 'require("./package.json").packageManager.replace(/^pnpm@/, "")')
sudo /usr/bin/env "PATH=$PATH" npm install --global --prefix /opt/hp2080/tooling "pnpm@$pnpm_version"

if ! id hp2080 >/dev/null 2>&1; then
  sudo useradd --system --user-group --home-dir /var/lib/hp2080 --shell /usr/sbin/nologin hp2080
fi
if ! sudo test -e /etc/hp2080.env; then
  sudo sh -eu -c 'umask 077; secret=$(openssl rand -hex 32); printf "JWT_SECRET=%s\n" "$secret" > /etc/hp2080.env'
fi
sudo chown root:root /etc/hp2080.env
sudo chmod 600 /etc/hp2080.env

sed "s/@DOMAIN@/$domain/g" deploy/Caddyfile > "$tmp/Caddyfile"
sudo caddy validate --config "$tmp/Caddyfile" --adapter caddyfile
sudo install -m 644 deploy/hp2080-api.service deploy/hp2080-cleanup.service /etc/systemd/system/
sudo install -m 644 deploy/hp2080-cleanup.cron /etc/cron.d/hp2080-cleanup
sudo systemctl daemon-reload
sudo systemctl enable hp2080-api.service
sudo systemctl enable --now cron.service

bash deploy/redeploy.sh

sudo install -m 644 "$tmp/Caddyfile" /etc/caddy/Caddyfile
sudo systemctl enable --now caddy.service
sudo systemctl reload caddy.service
echo "Caddy is configured for https://$domain."
