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

- The coordinator rotates through idle guests, reserving one coding turn per alias. Configure each VM once, with up to 16 distinct aliases. These workers share the existing goal deadline, token accounting and scheduler limits. The ceiling is still 16 active controllers. Managed Personal goals can reserve a wider share of the token budget for configured guests. Every dispatch must first fit on the coordinator. Only a committed transfer frees a local slot. A correction that returns to local execution waits for capacity. Reviews, integration and checks stay local. Personal Home reports configured guests, offloaded turns and workers in backoff without exposing SSH aliases. A configured guest can still be offline.
- A turn requires a Personal goal ticket in an active private copy with subscription file access. Attachments, additional permissions, documentation sources and imported project documents keep work local. The coordinator checks captured inputs against configured credentials, personal details and Gitleaks. Unexpected paths, links, ignored caches, non-text files, prompts above 512 KiB, more than 1,000 files or more than 4 MiB of source keep the turn local. Screening cannot detect every sensitive value. Use the same trust boundary on both machines.
- SSH requires a pinned host and disables interactive login and forwarding. Peyton sends a prompt and a verified snapshot over standard input only after the guest reports the matching release and ChatGPT availability. If a guest is unavailable before sending, Peyton can try another or continue locally. Consecutive failures before dispatch put a guest in backoff for one, two, four, eight and then ten minutes. After sending, the coordinator can retrieve a completed reply from the same guest. It never resends the coding request.
- A guest works in a new private directory with the usual Codex workspace sandbox and disabled external tools. Its scratch directory is removed at the end of the turn. The CLI's own login and session history may persist on that guest. An interrupted VM may also retain scratch files. Every guest turn has a 30-minute upper bound. Only a journalled first Build turn can continue after a disconnect.
- Peyton receives command and change events, requires usage within budget and validates the result and file inventory. It rechecks the original copy before replacing it. The run log identifies the successful worker by its position in the alias list. The coordinator independently tests and reviews the returned source before delivery. A rejected or oversized response leaves the original ticket source intact.

## Recovering an interrupted return

If SSH reports a connection failure after dispatch, Peyton makes one lookup on the original pinned guest. The coordinator retains the worker slot and any power lease, rechecks the release and sign-in, and sends only a one-turn lookup key. The SSH handshake has an 18-second limit.

For a ticket’s first journalled Build turn, the original guest process can keep coding for up to 90 seconds after unexpected SSH loss. It must still finish within the original run, mission and token limits. Keep both machines’ clocks synchronized. A private empty marker in the guest’s temporary reply directory signals work in progress. The worker refreshes it once per second and removes it after publication or failure. A lookup can wait up to 90 seconds for that same process. A missing marker leads straight to a completed receipt check. A marker with no heartbeat for ten seconds stops the wait. The total lookup limit is 108 seconds, including connection and transfer, and cannot extend the mission.

An explicit stop tells the guest to cancel over the active channel or the waiting lookup. If neither connection works, immediate cancellation is best effort. No cancelled result can be imported. A worker reboot, loss of the original coding process or a host policy that ends user processes on logout prevents in-flight completion. Use a dedicated guest service account and test the actual SSH session lifecycle before relying on this grace period.

The coordinator checks the returned event sequence against everything it has already recorded. It accepts missing events once, rejects contradictions, verifies usage and runs the usual source and result checks. The delivery evidence marks a recovered import. No model is invoked for lookup. A cancelled request, invalid message or lost lease cannot authorize a new coding turn. If retrieval fails, the coordinator leaves the ticket copy untouched and holds the alias out of rotation for 33 minutes. Restarting clears in-memory backoff. Broker lease protection persists separately.

The guest encrypts completed replies in a private temporary directory using a random key supplied over SSH stdin. The key stays out of files and command arguments. Replies expire after two minutes. Later writes prune expired ciphertext and keep at most 16 replies on a dedicated guest. Ciphertext may remain while the guest is idle. If temporary storage is unavailable, the original SSH transfer can still complete without recovery. Install the same updated release on both sides. No additional key setup or network listener is required.

### Restarting a coordinator

For a ticket’s first private Build turn, the coordinator journals a random seed and a binding check before dispatch. The service account needs a private writable home. The journal lives in `~/.peyton-worker-journal` (0700 directory and 0600 files), outside the workspace and its portable backups. Keep this directory private and exclude it from exports. It contains sensitive recovery material. The lookup key is derived from the seed, original run context, source fingerprint, release, pool configuration and worker position. A normal return removes the entry. New dispatches prune abandoned entries after 32 minutes.

On startup Peyton can wait for an in-flight turn and recover its encrypted reply while the original ticket copy still matches its starting point. The guest’s two-minute receipt window and the original run and mission deadlines still apply. Keep the same aliases, order, private host pins, service account, workspace location and release on restart. Peyton checks the goal, verified dependencies, queue, approvals, budget, source, sign-in and complete recorded event prefix. It requests replies in groups of up to four guests. This does not start VMs or release a broker quarantine.

All interrupted tickets must qualify before the queue resumes. Each reply rejoins its original run once, preserving usage and activity, then goes through artifact capture, claim checks, local verification and independent review. An expired or inconsistent reply, a changed copy, a missing journal, a correction or review in progress, a model turn that outlives the grace period or another crash during import holds the build. Peyton never reissues the original coding request during recovery. Owner stops and paused queues still take precedence.

## Optional automatic worker power management

A Debian coordinator can wake dedicated QEMU guests for eligible coding turns and request a graceful shutdown after an idle period. Configure one to sixteen workers in advance. The pool reuses recently active workers first. Parallel demand can bring up more guests. The configured VM list and the existing scheduler bound the pool. By default Peyton uses existing VMs. For on-demand creation, use [template slots](#on-demand-template-slots) below. Peyton never migrates or deletes VMs and leaves guests it found running powered on.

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
  "maxActivePerNode": 2,
  "workers": [
    {"name": "build-a", "node": "pve", "id": 211, "uuid": "f011b531-d92e-4e78-b40a-9c2c78851299"},
    {"name": "build-b", "node": "pve2", "id": 212, "uuid": "ccc731b4-411f-4f34-883d-e5a14a620ba4"}
  ]
}
```

The optional `maxActivePerNode` limits concurrent reservations on each named node to 1–16 (default 16). The broker chooses among the coordinator's eligible aliases. It prefers healthy nodes with fewer leased or protected slots and then warm guests. This measures Peyton reservations, not unrelated hypervisor load. A failed start deprioritises that node while other candidates are available. Configure separate nodes under the same Proxmox API origin. The limit does not migrate VMs or clone across nodes.

4. Shut down the idle workers. Run `bash /opt/peyton/current/scripts/proxmox/elastic.sh` as root. The installer creates a separate systemd account and service. Only the broker loads the Proxmox token. Its local socket accepts requests for configured aliases from the coordinator group. Access to that account can trigger power use for these VMs. Check `systemctl status peyton-elastic`. Startup checks the configuration and socket. It makes no power requests until the first eligible turn.
5. Put `PEYTON_GOAL_WORKERS=build-a,build-b` and `PEYTON_ELASTIC=1` on separate lines in `/etc/peyton.env`, matching the configured names. Restart `peyton.service` when idle. Submit a Personal goal and check the run log, the Proxmox task history and `journalctl -u peyton-elastic`. Ensure the first VM starts and gracefully shuts down after the idle period plus the 30-second polling interval.

### On-demand template slots

Use this option on a private Proxmox network when you want to reserve capacity in advance but allocate the disk and VM only on first demand. Each slot can create one full QEMU clone, on the same node as the template. The standard idle shutdown policy retains the disk for later turns. There is no automatic disposal or replacement. Creating a slot can consume a full guest's worth of storage even if login or the build later fails. Check capacity for the entire pool.

1. Prepare a dedicated, stopped Debian worker template using the same release as the coordinator. Keep the template immutable, disable automatic startup and HA, and exclude hook scripts, passthrough devices, shared writable disks, project data and all secrets. Include only the restricted coordinator **public** key for worker access. Never capture a signed-in Codex home, SSH host private keys, SSH client secrets, a fixed IP shared by multiple guests or a live machine identity in the template.
2. Arrange per-guest identity at first boot. Each guest needs a unique machine ID, fresh host keys and a private address resolvable through its SSH alias. For fully unattended use, supply your own authenticated first-boot enrollment for the individual guest, including SSH host trust (e.g. a private SSH host CA pin with a distinct principal per alias) and an authorized Codex login. The broker supplies no cloud-init secrets or login automation. Without enrollment, complete the sign-in and host-key verification steps above once per new guest via the private console. The coordinator can continue locally when the handshake fails. Never disable host key verification. A clone's Proxmox name alone does not configure guest DNS.
3. Reserve an unused destination VMID in the cluster and an exclusive SSH alias. On the source node, inspect the template using `pvesh get /nodes/pve/qemu/900/config --current 1 --output-format json` with your own node and template ID. Check the VM name, template flag, SMBIOS UUID, configuration digest, network and disks against the trusted source. The digest covers configuration, not disk contents. Keep the template and its underlying storage under trusted administration and freeze modifications during provisioning.
4. Grant the isolated broker account and its privilege-separated token the additional [QEMU clone permissions](https://github.com/proxmox/qemu-server/blob/master/src/PVE/API2/Qemu.pm) scoped to the intended resources. These include `VM.Audit` and `VM.Clone` on the template, `VM.Allocate`, `VM.Audit` and `VM.PowerMgmt` on each reserved destination, `Datastore.AllocateSpace` on the required storage and `SDN.Use` on the associated network. Verify local permission requirements before enabling this mode. Allocation is more powerful than power management and can allow removal of a VM. Never grant that permission on a path covering unrelated machines.
5. In `workers.json`, replace a fixed worker entry with an entry like the following. Substitute the verified values. The outer ID is the unused destination. The nested ID identifies the trusted source. Omit the outer `uuid` because Proxmox generates a new UUID. `storage` selects the destination datastore. Use the same broker installation and coordinator environment settings as above.

```json
{
  "node": "pve",
  "id": 211,
  "name": "build-a",
  "template": {
    "id": 900,
    "name": "worker-base",
    "uuid": "46b4fd60-0abb-4ba4-aaac-57e877819985",
    "digest": "0123456789abcdef0123456789abcdef01234567",
    "storage": "local-lvm"
  }
}
```

The first eligible turn triggers template checks and [an explicit free-ID check](https://github.com/proxmox/pve-manager/blob/master/PVE/API2/Cluster.pm). Proxmox handles concurrent allocation at creation. The broker records its intent before submitting the clone request. It requires the source VM's successful `qmclone` task, a matching destination description marker and a stopped guest with a fresh UUID before normal power management begins. Preserve the marker and the broker database. Names, storage, template choice and VM IDs come only from the operator configuration.

A slow clone may outlast the first ticket's wait. Later demand resumes the saved task, including after a broker restart. The worker must still pass the SSH and release checks. If a submission reply was lost, a task failed, the template changed or the marker or UUID no longer matches, the broker refuses to resubmit or adopt another VM. Inspect the Proxmox tasks, storage and guest through the management console. Retire that slot from the configuration and select a fresh VMID after resolving any partial allocation. Do not clear the lease database or reuse a reserved ID to retry. Once a clone is commissioned, upgrade it as an existing guest. Use a new slot when changing template policy.

### Recovery and maintenance

The broker checks current and pending VM identity, lock and HA state, and waits for a successful start task. SSH host key and worker release checks still apply. Selection and connection share up to two minutes within the existing deadline. Each lease attempt and a cold guest's connection retries get at most one minute each. Missing or busy workers allow local fallback. Once the source is sent, the no-replay rule applies.

The broker records boot ownership in `/var/lib/peyton-elastic/leases.sqlite`. It rechecks the VM identity, QEMU PID and estimated boot time before requesting shutdown with forced stop disabled. An interrupted lease reserves the guest for up to 33 minutes, covering the worker execution deadline. An ambiguous power task, configuration change or missing ownership can leave a guest on. Inspect it in Proxmox before intervening. Do not restore an old lease database onto live infrastructure.

Upgrade the broker and coordinator together. Older brokers reject the new candidate list and the coordinator falls back locally. For upgrades or configuration changes, wait for the queue and worker shutdowns to finish. Stop `peyton-elastic` before updating the coordinator. Rerun the installer from the updated release to reload the service definition. To disable power management, remove both worker variables while idle, restart Peyton and run `systemctl disable --now peyton-elastic`. You can then reconfigure ordinary always-on SSH workers.
