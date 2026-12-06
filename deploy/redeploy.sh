#!/usr/bin/env bash
set -euo pipefail

cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.."
if [[ "$(pwd -P)" != /srv/hp2080 ]]; then
  echo "Run this from the checkout at /srv/hp2080." >&2
  exit 1
fi

export PATH="/opt/hp2080/node/bin:/opt/hp2080/tooling/bin:$PATH"
sudo true
pnpm install --frozen-lockfile --prod=false
pnpm build

public=/var/www/hp2080
sudo install -d -m 755 "$public/releases"
release=$(sudo mktemp -d "$public/releases/$(git rev-parse --short HEAD).XXXXXX")
sudo cp -R -- apps/web/dist/. "$release/"
sudo chmod -R a+rX -- "$release"

sudo systemctl restart hp2080-api.service
for attempt in {1..20}; do
  if curl --fail --silent --max-time 2 http://127.0.0.1:3001/api/health >/dev/null; then
    ready=1
    break
  fi
  sleep 1
done
if [[ ${ready:-0} != 1 ]]; then
  echo "The API did not become healthy. The current web release is still in place." >&2
  exit 1
fi

next="$public/.current-$(basename -- "$release")"
sudo ln -s -- "$release" "$next"
sudo mv -Tf -- "$next" "$public/current"
echo "Published $(basename -- "$release")."
