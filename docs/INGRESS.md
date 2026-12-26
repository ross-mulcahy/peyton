# Automatic DNS and HTTPS for self-hosted goals

Use this optional setup on a **dedicated Debian coordinator** that can serve public websites. It reserves 1–8 addresses in a Cloudflare DNS zone. Each address takes one future verified Personal self-hosted goal and follows its feedback builds. The domain, number of sites and database choice come from the operator. Projects cannot choose a host, port or proxy target.

The HTML, scripts and other static assets of every deployed app are public. SQL access requires sign-in. Use [manually reserved private sites](SELF_HOSTED_APPS.md) for private assets, split DNS, a shared proxy or a guest behind carrier-grade NAT.

## Prepare the guest once

1. Install the [coordinator](PROXMOX.md) and choose a dedicated DNS suffix under a zone you control. Reserve the names `app-1` through `app-N` under that suffix. Avoid wildcards, delegated subzones and competing DNS automation there. Use a stable public IPv4 address. Route inbound TCP 80 and 443 to this VM. The guest must also reach its own public address on 443, which may require NAT loopback. Keep the dashboard on 4311 and ports 4450–4457 private.
2. Install Debian's `caddy` package. On a fresh guest, if the package started an unused default site, run `systemctl disable --now caddy.service` before proceeding. Peyton runs a separate Caddy service with its own certificate storage. Never displace an existing proxy. Check [Caddy's automatic HTTPS requirements](https://caddyserver.com/docs/automatic-https) and authorize public certificate issuance for the reserved names. They can appear in certificate transparency logs before a build is assigned.
3. Create a [Cloudflare token](https://developers.cloudflare.com/fundamentals/api/get-started/create-token/) limited to DNS edit access on just this zone. As root, prepare two private files. Paste only the token into the token file using a secure editor. Keep it out of command history, app settings, prompts and source control.

```sh
install -d -o root -g root -m755 /etc/peyton-ingress
cd /etc/peyton-ingress
(umask 077 && touch config.json token)
chmod 600 config.json token
```

4. Put the following structure in `config.json`. Replace the zone ID, DNS suffix and address. The example uses a documentation address which the installer rejects. With two slots, the names will be `app-1.apps.example.com` and `app-2.apps.example.com`. Choose a capacity between 1,024 and 100,000 record IDs per site.

```json
{
  "zoneId": "replace-with-32-lowercase-hex-digits",
  "suffix": "apps.example.com",
  "address": "192.0.2.1",
  "slots": 2,
  "capacity": 25000,
  "postgres": false
}
```

SQLite is the default. For PostgreSQL, set `postgres` to `true`. On a fresh dedicated PostgreSQL 17 cluster run `bash /opt/peyton/current/scripts/proxmox/postgres.sh N` as root once with the slot count (1–8). If the role already exists, use the [manual database instructions](SELF_HOSTED_APPS.md#postgresql) for empty databases named `peyton_edge_1`, `peyton_edge_2` and so on. The services use local peer authentication.

## Start the pool

Run as root, before creating your first self-hosted project.

```sh
bash /opt/peyton/current/scripts/proxmox/ingress.sh
systemctl status peyton-proxy.service peyton-ingress.timer
journalctl -u peyton-ingress -u peyton-proxy -n 50
```

The installer [checks existing records](https://developers.cloudflare.com/api/dns/records/methods/list/) before reserving sites. A separate service [creates DNS-only A records](https://developers.cloudflare.com/api/dns/records/methods/create/) with an installation-specific comment. It never replaces or deletes existing records. DNS creation and lookup are separate API operations. Keep exclusive control of the reserved names. A foreign record, changed target, duplicate or missing marker prevents a readiness report. A missing record is recreated. The token stays with the installer and the DNS service. Caddy uses automatic HTTPS for issuance and renewal. The DNS service checks every 90 seconds and retries on errors.

After certificate issuance, `waiting for deployment` means the site health endpoint returned HTTP 503. That is expected for an empty slot. For a populated site inspect the site service and database. A site named `peyton-ingress-1` has units `peyton-site-peyton-ingress-1.service` and `peyton-sync-peyton-ingress-1.timer`.

Choose **Personal → Build from goal → Self-hosted web app**. When the delivery finishes, a site timer publishes the verified build. Before the dashboard links to it, the monitor requires a single matching DNS address, a trusted TLS connection to that address with the selected hostname, a matching release hash from `/api/health` and HTTP 401 on anonymous `/api/state`. Results expire after four minutes. This check is from the guest. It cannot verify reachability from every client network. It controls the link, not public network access. Follow [site operations](SELF_HOSTED_APPS.md#manage-access-and-releases) for sign-in and rollback.

## Recovery

Re-run the installer with the same files after an interruption. It checks slot identity and generated units before reuse. An existing incomplete database may require restoration. The installed plan is fixed. Keep `/etc/peyton-ingress`, `/var/lib/peyton-proxy`, site data, registry and the coordinator together in encrypted off-host backups. Rotate the token by replacing the private token file. Each timer run reads a fresh copy. Do not remove the owner file or change record comments.

To retire the pool, stop and disable `peyton-ingress.timer` and `peyton-proxy.service`, stop `peyton-ingress.service` and the per-site timers and services, then inspect and remove only the DNS records you own before releasing the address. Preserve data backups. Turning off the dashboard or removing a link alone does not close an exposed proxy.
