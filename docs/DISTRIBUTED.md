# Private coding workers for Peyton

The [Proxmox coordinator](PROXMOX.md) works on its own. Optional dedicated Debian guests can take coding turns from its Personal goal queue. Use only guests you control and trust with the full prompt and generated source. Each guest runs the Codex CLI with its own ChatGPT sign-in. Model inference still uses the account's normal provider. Work projects, ordinary tickets, planning, reviews, verification, final integration checks and deployment stay on the coordinator.

## Add a guest

1. On a new private VM, install the **same release archive** as the coordinator with `bash scripts/proxmox/install.sh worker` as root. The worker role creates the service account and runtime. It does not initialize a project database. Provide OpenSSH server on the private network only. Limit SSH to the coordinator and your normal administrative path. Never expose a worker to the internet.
2. As the guest's `peyton` account, sign in once with `codex login` and confirm `codex login status` reports ChatGPT. Use the same CLI and supported models on each host. Keep home and session logs private. Do not copy the coordinator's home, workspace, connection file or login credentials.
3. Give the coordinator's `peyton` account a dedicated SSH identity for this guest. Use a separate key from administrative keys. Add **only its public key** to the worker's `/var/lib/peyton-home/.ssh/authorized_keys` with these options on the same line before the public key. Replace both placeholders. Keep the directory mode 700 and files mode 600, owned by `peyton`.

```text
restrict,from="COORDINATOR_PRIVATE_IP",command="/usr/local/bin/node /opt/peyton/current/scripts/goal-worker.mjs" PUBLIC_KEY
```

4. Verify the guest's SSH host key through the VM console. Pin the verified key in the coordinator account's `known_hosts`. In its `/var/lib/peyton-home/.ssh/config`, assign an alias and a key usable by the service without interactive prompts. Replace the reserved example address below with a private address.

```sshconfig
Host build-a
    HostName 192.0.2.10
    User peyton
    IdentityFile ~/.ssh/peyton-build-a
    IdentitiesOnly yes
    StrictHostKeyChecking yes
```

5. Check readiness as the coordinator account. This probe sends no project data and makes no generation request. The worker prints its release fingerprint and then exits when it sees EOF. A nonzero exit after that first line is expected for this empty request.

```sh
ssh -T -oBatchMode=yes -oStrictHostKeyChecking=yes build-a /usr/local/bin/node /opt/peyton/current/scripts/goal-worker.mjs </dev/null
node -p "require('/opt/peyton/current/build-info.json').sourceSha256"
```

6. Repeat for additional workers. Set `PEYTON_GOAL_WORKERS=build-a,build-b` in the coordinator's `/etc/peyton.env`, using only the aliases you installed. Restart `peyton.service` when the queue is idle. Remove that variable and restart while idle to return to local execution.

## What happens during a build

- The coordinator rotates through idle guests, reserving one coding turn per alias. Configure each VM once, with up to 16 distinct aliases. These workers share the existing goal deadline, token accounting and scheduler limits. They do not multiply the concurrency cap. When all guests are busy, additional turns run locally.
- A turn requires a Personal goal ticket in an active private copy with subscription file access. Attachments, additional permissions, documentation sources and imported project documents keep work local. The coordinator checks captured inputs against configured credentials, personal details and Gitleaks. Unexpected paths, links, ignored caches, non-text files, prompts above 512 KiB, more than 1,000 files or more than 4 MiB of source keep the turn local. Screening cannot detect every sensitive value. Use the same trust boundary on both machines.
- SSH requires a pinned host and disables interactive login and forwarding. Peyton sends a prompt and a verified snapshot over standard input only after the guest reports the matching release and ChatGPT availability. If a guest is unavailable before sending, Peyton can try another or continue locally. It skips failed guests for a minute. Once sent, a lost response fails the turn without silently replaying it.
- A guest works in a new private directory with the usual Codex workspace sandbox and disabled external tools. Its scratch directory is removed at the end of the turn. The CLI's own login and session history may persist on that guest. An interrupted VM may also retain scratch files. The guest has a 30-minute upper bound per turn and cancels on disconnect.
- Peyton receives command and change events, requires usage within budget and validates the result and file inventory. It rechecks the original copy before replacing it. The run log identifies the successful worker by its position in the alias list. The coordinator independently tests and reviews the returned source before delivery. A rejected or oversized response leaves the original ticket source intact.

## Optional automatic worker power management

A Debian coordinator can wake dedicated QEMU guests for eligible coding turns and request a graceful shutdown after an idle period. Configure one to sixteen workers in advance. The pool reuses recently active workers first. Parallel demand can bring up more guests. The configured VM list and the existing scheduler bound the pool. Peyton does not create, clone, migrate or delete VMs. It leaves guests it found running powered on.

### Configure once

1. Complete the SSH setup above. For each worker, use the same simple name for its Proxmox VM and SSH alias, e.g. `build-a`. Give each VM a distinct SMBIOS UUID, disable automatic startup and exclude it from HA. Verify the node, VM ID, name and UUID in Proxmox. Check that the SSH alias points at the same guest. Use stable addresses. The guest must support graceful ACPI shutdown or the QEMU guest agent. Only one coordinator should use these workers. Do not mix in other jobs or manually repurpose a worker during a lease.
2. Create a dedicated, privilege-separated API token. Grant its service user and token only `VM.Audit` and `VM.PowerMgmt` on each exact worker path such as `/vms/211`. These permissions allow reading the VM and changing power state. Do not grant cluster, host, coordinator or unrelated VM access. Verify the required calls against your [Proxmox API viewer](https://pve.proxmox.com/pve-docs/api-viewer/). The broker uses the [QEMU configuration and power endpoints](https://github.com/proxmox/qemu-server/blob/master/src/PVE/API2/Qemu.pm) and reads [its own task status](https://github.com/proxmox/pve-manager/blob/master/PVE/API2/Tasks.pm).
3. On the coordinator, as root, create `/etc/peyton-elastic` with mode 700. Place the following three root-owned files there with mode 600. Use a private editor or secret manager. Keep the token out of the coordinator environment, prompts and repository.
   - `ca.pem` contains the trusted issuing CA for the Proxmox endpoint, obtained and verified separately. Use the hostname on the certificate.
   - `token` contains the single line `USER@REALM!TOKEN_ID=TOKEN_SECRET` with your own values.
   - `workers.json` sets the HTTPS origin, idle period in whole minutes (2 to 240, default 10) and explicit VM identities. Replace every example value.

```json
{
  "origin": "https://pve.example.com:8006",
  "idleMinutes": 10,
  "workers": [
    {"name": "build-a", "node": "pve", "id": 211, "uuid": "f011b531-d92e-4e78-b40a-9c2c78851299"},
    {"name": "build-b", "node": "pve", "id": 212, "uuid": "ccc731b4-411f-4f34-883d-e5a14a620ba4"}
  ]
}
```

4. Shut down the idle workers. Run `bash /opt/peyton/current/scripts/proxmox/elastic.sh` as root. The installer creates a separate systemd account and service. Only the broker loads the Proxmox token. Its local socket accepts requests for configured aliases from the coordinator group. Access to that account can trigger power use for these VMs. Check `systemctl status peyton-elastic`. Startup checks the configuration and socket. It makes no power requests until the first eligible turn.
5. Put `PEYTON_GOAL_WORKERS=build-a,build-b` and `PEYTON_ELASTIC=1` on separate lines in `/etc/peyton.env`, matching the configured names. Restart `peyton.service` when idle. Submit a Personal goal and check the run log, the Proxmox task history and `journalctl -u peyton-elastic`. Ensure the first VM starts and gracefully shuts down after the idle period plus the 30-second polling interval.

### Recovery and maintenance

The broker checks current and pending VM identity, lock and HA state, and waits for a successful start task. SSH host key and worker release checks still apply. The coordinator allows up to a minute to acquire a lease, then retries a cold guest's pre-dispatch SSH connection for about another minute, within the existing deadline. Missing or busy workers allow local fallback. Once the source is sent, the no-replay rule applies.

The broker records boot ownership in `/var/lib/peyton-elastic/leases.sqlite`. It rechecks the VM identity, QEMU PID and estimated boot time before requesting shutdown with forced stop disabled. An interrupted lease reserves the guest for up to 33 minutes, covering the worker execution deadline. An ambiguous power task, configuration change or missing ownership can leave a guest on. Inspect it in Proxmox before intervening. Do not restore an old lease database onto live infrastructure.

For upgrades or configuration changes, wait for the queue and worker shutdowns to finish. Stop `peyton-elastic` before updating the coordinator. Rerun the installer from the updated release to reload the service definition. To disable power management, remove both worker variables while idle, restart Peyton and run `systemctl disable --now peyton-elastic`. You can then reconfigure ordinary always-on SSH workers.
