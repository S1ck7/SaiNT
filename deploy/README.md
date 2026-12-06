# Public deployment

The Ubuntu 24.04 deployment serves the built product with Caddy and runs the API on loopback under systemd. The SQLite database lives in `/var/lib/hp2080`.

## Set up the VM

1. Provision the Ubuntu VM with a stable public IP and install your SSH public key. Allow HTTP and HTTPS inbound on ports 80 and 443, and restrict SSH to your management IP. [Ubuntu VM quickstart](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/quick-create-portal?tabs=ubuntu)
2. Add a DNS A record for the chosen `sick7.tech` hostname pointing to the VM's public IP. Publish an AAAA record only if the VM serves IPv6. Caddy uses that hostname and the public listeners to provision HTTPS. [Caddy automatic HTTPS](https://caddyserver.com/docs/automatic-https)
3. SSH in as the sudo-enabled checkout owner and run the following. Substitute the hostname you configured.

```sh
sudo install -d -m 755 -o "$(id -un)" -g "$(id -gn)" /srv/hp2080
git clone https://github.com/sucheasilviu/SaiNT.git /srv/hp2080
cd /srv/hp2080
deploy/setup.sh id.sick7.tech
```

Setup expects a dedicated VM and manages its default Caddyfile. It installs Ubuntu packages, a checksum-verified Node.js 22 release, and the pnpm version pinned in `package.json`. It generates a signing secret on first install in the root-owned `/etc/hp2080.env`. Keep any optional server credentials in that file and edit it with `sudoedit`. [Node.js 22 downloads](https://nodejs.org/en/download/archive/v22) · [pnpm installation](https://pnpm.io/installation)

## Verify the public deployment

```sh
curl -fsS https://id.sick7.tech/api/health
curl -s -o /dev/null -w '%{http_code}\n' https://id.sick7.tech/dev/verify
curl -s -o /dev/null -w '%{http_code}\n' -X POST https://id.sick7.tech/api/tamper/swap-audio
```

The health endpoint should return `{"ok":true}`. Both developer URLs should return HTTP 404. On a phone, open the sign-up page, complete the camera check and submit, then record a video at `/record` and check its download at `/check`.

If HTTPS is still provisioning, check the installed services and DNS records.

```sh
sudo systemctl status caddy hp2080-api
sudo journalctl -u caddy -u hp2080-api -n 100 --no-pager
```

## Redeploy

```sh
cd /srv/hp2080
git pull --ff-only && deploy/redeploy.sh
```

The script installs from the lockfile, builds a new web release, restarts the API, waits for local health, and switches Caddy's document root to the new release. SQLite and the signing secret live outside the checkout.

A VM without access to the private GitHub repository can pull a bundle over SSH. First run `git rev-parse HEAD` in `/srv/hp2080` on the VM. In an authorized local clone, update `main` and create `hp2080-main.bundle` with `git bundle create hp2080-main.bundle main ^<deployed-commit>`, substituting the VM's commit. Copy the bundle to the VM over SSH. Then run `git pull --ff-only /path/to/hp2080-main.bundle main && deploy/redeploy.sh` from `/srv/hp2080`.

The cleanup job runs nightly at 03:17 server time. It removes sessions older than a day that have no ledger proof, including their live chunk rows. Check its most recent run with `sudo journalctl -u hp2080-cleanup -n 20 --no-pager`.
