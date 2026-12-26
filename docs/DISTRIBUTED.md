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
