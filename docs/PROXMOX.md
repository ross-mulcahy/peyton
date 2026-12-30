# Run Peyton in a Proxmox VM

Use a **dedicated Debian 13 VM** with systemd. The coordinator stays available when your Mac sleeps. It runs one private Peyton workspace, including planning, ticket scheduling, integration, verification and deployment. The coordinator can work alone without a Proxmox login. An optional isolated power broker uses a restricted API token to start and retire dedicated worker VMs.

## First installation

1. Create a 64-bit Debian 13 VM on a trusted network. Start with 4 vCPUs, 8 GiB RAM and 64 GiB of persistent local disk. These are starting sizes. Increase them for concurrent goals, browser checks and artifacts. Enable startup at boot in Proxmox. Use a private administrative SSH connection and a firewall. Keep the guest dedicated to this operator. All local users able to reach the coordinator have access to its dashboard. Keep port 4311 on loopback. Do not proxy it to a public or shared network.
2. Transfer the release archive and its checksum to a new directory in the guest. The release includes the runtime source and guides. It excludes your Mac database, provider credentials, SSH keys, packaged desktop app and project files. Use the same release for every worker. To generate the archive from a trusted release checkout, run `npm run guest:package` on your Mac. Compare the archive hash with one obtained from a trusted source.
3. On the guest, as root in that directory, run the following. The installer targets a fresh VM. It downloads Debian packages, pinned Node 26 and Gitleaks binaries verified by SHA-256, the pinned Codex CLI and locked production dependencies. It reserves the peyton account and the node, npm, codex and gitleaks names in /usr/local/bin.

```sh
sha256sum -c peyton-guest-*.tar.gz.sha256
tar -xzf peyton-guest-*.tar.gz
bash scripts/proxmox/install.sh coordinator
runuser -u peyton -- /usr/local/bin/codex login --device-auth
runuser -u peyton -- /usr/local/bin/codex login status
systemctl is-enabled peyton
curl -fsS http://127.0.0.1:4311/api/build
```

The installer retains verified Node and Gitleaks archives in `/var/cache/peyton-tools` under their SHA-256 digests. To prefill a trusted template, copy those two files from a guest of the same architecture or supply the archives under the digests pinned in `scripts/proxmox/tools.sh`. The installer verifies each private copy before use and downloads a replacement if the checksum differs. Debian packages, the Codex CLI and npm dependencies still require network access.

Sign in with the ChatGPT account you intend to use for coding on this guest. Follow the [Codex authentication guide](https://developers.openai.com/codex/auth/) if device login is unavailable. The dashboard and tests work without sending a model request. Goal execution requires a signed-in subscription provider and independent review enabled.

4. On your computer, use [SSH local forwarding](https://manpages.debian.org/trixie/openssh-client/ssh.1.en.html) with the guest's private SSH destination. Keep the local port number identical so browser origin checks stay intact.

```sh
ssh -N -o ExitOnForwardFailure=yes -L 127.0.0.1:4311:127.0.0.1:4311 admin@peyton-vm
```

Open [the guest dashboard](http://127.0.0.1:4311). Closing the SSH tunnel leaves Peyton running. The Mac app on port 4310 uses a separate workspace. Do not share a live SQLite volume between the two systems. A temporary app preview has its own loopback port. Forward that number the same way, or use the deployed site.

## From a goal to a site

Before starting the first project, choose one deployment path.

- For internal apps, [reserve private sites](SELF_HOSTED_APPS.md) and configure an internal HTTPS proxy.
- For public apps, [configure a Cloudflare and Caddy pool](INGRESS.md) once. Peyton can then assign a hostname, create DNS records and check the certificate and deployment automatically. Reserve these slots only for projects whose web files may be public. Use separate coordinators for private and public pools because automatic site assignment uses the next eligible project.
- Both paths use SQLite by default. To store application data in [PostgreSQL](SELF_HOSTED_APPS.md#postgresql), prepare the databases before creating sites.

The coordinator stays private. Anyone who can reach a site can view its web files. SQL data requires sign-in.

Choose **Personal → Build from goal → Self-hosted web app** and describe the result. Peyton uses its supplied SQL contract for the product and tests the UI locally. Each free automatic site follows one future verified project and its feedback builds. An active release shows a site link after the dashboard refreshes. Managed links wait for external checks. For manually provisioned sites, the link reflects the guest's database pointer and you should check DNS and HTTPS independently. The operator issues private access links using the [site CLI](SELF_HOSTED_APPS.md). A goal with no reserved address still delivers a checked local build. Use a specific UUID to bind it later. Ordinary local builds and Work projects never take these slots.

Add [trusted private workers](DISTRIBUTED.md) to move eligible coding turns to other guests. Enable the optional power broker for on-demand boot and idle shutdown. Optional template slots create a full clone on first demand. Each new guest needs its own trusted SSH identity and provider enrollment. The planner, verification and integration authority stay on the coordinator. Up to 16 workers share one budget across a maximum of 64 tickets. Resource limits can reduce parallelism. A 4-vCPU coordinator reserves one CPU even when remote workers are available.

## Continuing ownership

New sites installed by `site.sh` include a recovery timer. On existing sites enable [release recovery](SELF_HOSTED_APPS.md) separately. Each timer checks local service health and replays startup in a disposable Chromium process. Allow memory for concurrent checks on a multi-site host.

The **Maintain this app after delivery** option on a new Personal self-hosted goal enables follow-up work on the coordinator that owns the project. It is selected by default in the goal form. Existing projects stay off until enabled. A standalone web upload has no project or subscription authority. It can still use the recovery timer. A separate Mac workspace cannot monitor guest receipts.

## Operations and recovery

- The [systemd service](https://manpages.debian.org/trixie/systemd/systemd.service.5.en.html) starts on guest boot. New installations and coordinator upgrades include a supervisor that waits for the private dashboard to read the workspace and confirm the expected process, writer lock, data folder and release. It checks again every 30 seconds. Only the supervisor can send readiness and watchdog updates. Keep port 4311 on loopback.
- A failed check gives the coordinator time to recover. If startup cannot finish within three minutes or the supervisor goes three minutes without confirming a healthy response, systemd stops the service group, allows 45 seconds for shutdown and restarts it. Systemd also restarts after an unexpected exit, including a clean exit. Restart delays increase from 15 seconds to five minutes. An explicit `systemctl stop peyton` stays stopped until the next start or boot. These checks cover service responsiveness inside a running guest. They cannot restart a powered-off VM or diagnose an individual stalled ticket.
- Inspect `systemctl status peyton`, `journalctl -u peyton -n 50` and the dashboard. The journal records when a check first fails and when service resumes. The coordinator checks the existing database with SQLite quick_check before opening for writes. If the check fails, preserve the volume and recover from a verified backup before starting it again. A restart can leave interrupted work held until its receipts and remaining budget allow recovery. Finish active goals before planned maintenance. A previously repaired JSON join may now resolve automatically to different bytes and fail an old receipt check.
- Only host-selected Node and Python goal regressions use the Linux [Bubblewrap sandbox](https://manpages.debian.org/trixie/bubblewrap/bwrap.1.en.html). It requires unprivileged user namespaces. The project is mounted read-only and tests run in a separate network namespace. Browser journeys use sandboxed Debian Chromium. The coordinator runs Python, Node and Chromium startup checks under its own systemd restrictions. If startup fails, inspect the service journal. Missing isolation blocks checks. Do not disable sandboxing. macOS signing, Finder, native UI automation and arbitrary macOS command profiles remain desktop features.
- The guest keeps its workspace and builds in `/var/lib/peyton`. The service refuses to initialize replacement state during startup. The account home `/var/lib/peyton-home` stores separate sign-in and SSH configuration. The site services use `/var/lib/peyton-sites`, including a shared private `.bindings` registry. Protect all three with encrypted, off-host backups. Prefer coordinated stopped-VM backups and practice recovery in an isolated guest with networking restricted. Never run two copies with the same production identities.
- Before a coordinator upgrade, confirm no work is active. Stop the site sync, backup and recovery timers. Wait for any jobs already running to finish. Back up the entire VM. The following optional **offline coordinator copy** verifies SQLite and file contents. It includes private workspace data and excludes the separate account home, site data and external project folders. Store the copy on protected storage. These commands create a fresh backup and a separate recovery rehearsal.

```sh
systemctl stop peyton
install -d -o peyton -g peyton -m 700 /var/backups/peyton
tool=/opt/peyton/current/scripts/proxmox/backup.mjs
runuser -u peyton -- node "$tool" backup /var/backups/peyton/before-update
runuser -u peyton -- node "$tool" restore /var/backups/peyton/before-update /var/backups/peyton/rehearsal
```

If enabled, stop the idle power broker, site backup and recovery timers, observation timers and the ingress timer before switching releases. Wait for any running checks to finish. Restart the optional services after validating the new release.

To resume without upgrading, start Peyton again. To upgrade, extract the trusted new archive in a fresh directory, then run `bash scripts/proxmox/install.sh coordinator upgrade` there. It requires the existing service to be inactive and preserves state. Upgrade idle workers with `bash scripts/proxmox/install.sh worker upgrade` from their new archives. Restart site services and timers after verifying the guest release. For coordinator recovery, retain the failed state, restore the verified copy at the original absolute path with the matching release and verify history before resuming. Use a whole-VM recovery if account or site state was lost. [Site rollback and database recovery](SELF_HOSTED_APPS.md) are independent of coordinator upgrades.
