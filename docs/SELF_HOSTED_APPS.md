# Host a Peyton app on a Debian guest

Peyton can run a finished web app on the [Proxmox coordinator](PROXMOX.md) while your Mac is off. Each site has a loopback listener, its own SQLite database and a dedicated HTTPS origin. A systemd timer checks for new verified deliveries every minute. The app keeps serving its current release while Peyton builds an update.

## Reserve a site before starting a project

1. Choose a dedicated HTTPS hostname for each app. Sites on different ports of one hostname would share browser cookies. Use this mode only when any future self-hosted project can safely appear at any of the available addresses. Anyone who can reach the site can download its HTML and assets. The SQL data requires sign-in.
2. As root in the Debian guest, run the command below once per address, before starting the goal. The arguments specify the unique site name, canonical HTTPS origin without a trailing slash, `auto`, unused local port and optional record capacity. To bind a specific existing self-hosted project instead, replace `auto` with its original project UUID from `/var/lib/peyton/builds/`.

```sh
bash /opt/peyton/current/scripts/proxmox/site.sh notes https://notes.example.com auto 4320 25000
systemctl status peyton-site-notes.service peyton-sync-notes.timer
journalctl -u peyton-sync-notes.service -n 25
```

3. Configure an HTTPS proxy on the same VM. Forward only this hostname to the site port, preserve the Host header, disable caching and keep the coordinator port 4311 private. A private DNS name and trusted internal certificate work for a LAN. For example, a Caddy site block for a domain you control is

```
notes.example.com {
    reverse_proxy 127.0.0.1:4320
}
```

4. On the coordinator, start a **Personal** goal and select **Self-hosted web app · private SQL on your server**. Only this mode supports automatic publication to your guest. A local-only build, a public cloud goal, a restored project or a Work project is ineligible. Each automatic timer claims the oldest unclaimed eligible root that was created after registration and has a finished delivery. A failed or cancelled goal without a delivery leaves the address available. Claims are exclusive across sites. The order in which the timers run determines which hostname is assigned. A project that predates all available slots needs an explicit UUID binding.
5. Once the first delivery finishes, verify that `https://notes.example.com/api/health` returns the active release hash and anonymous `/api/state` returns HTTP 401. A waiting project can be registered before delivery. The host returns HTTP 503 for the app and data API until a verified release exists. Sign in using the owner command below. Site setup creates no DNS records, firewall rules or certificates.

**Binding scope.** Run the status command below to see the assigned project ID in `binding.rootId`. An unclaimed site has a null root ID. Once claimed, a site stays assigned across publication or feedback failures, deletion, restart and rollback. It never silently switches to the next project. The site host strips browser-supplied workspace keys and enforces owner, editor and viewer access with secure cookies. It never runs uploaded server code.

The timer follows the selected root through one continuous chain of **Give feedback** deliveries in self-hosted mode. Feedback on a self-hosted project keeps the same target. Use a separate local project for work you want to keep private. The host checks the final receipt, test evidence, desktop and mobile checks, full delivery hash, parent relationship and current branch. It scans the exact frozen public files with Gitleaks and checks the delivery again before updating the database. A changed build, two completed feedback branches or missing evidence holds publication. Keep the intended branch unambiguous. Check the sync service journal if updates stop. A successful sync verifies source and storage locally. It cannot certify external DNS, TLS or connectivity.

## Manage access and releases

In a private terminal on the guest, run the CLI as the service account. These examples assume a root shell.

```sh
site=/var/lib/peyton-sites/notes
app() { runuser -u peyton -- /usr/local/bin/node /opt/peyton/current/scripts/hosted-app.mjs "$@"; }
app status "$site"
app login "$site"
app invite "$site" viewer 'Reviewer'
app members "$site"
app revoke "$site" MEMBER_UUID
app rollback "$site"
```

`login` prints a one-use owner URL valid for one minute. `invite` issues a one-use URL for a viewer or editor valid for ten minutes. Share only the intended member's link privately. Up to 16 member slots are available. Invited users can see all current shared records, including archives. Browser sessions last up to 30 days. Revocation takes effect on subsequent requests. No invitations are sent automatically.

Rollback swaps the active and previous web releases atomically, retaining data, revision counters and memberships. It also pauses automatic publication so the next timer tick cannot undo the rollback. Run rollback again to reactivate the latest tracked release and resume automatic updates. After upgrading Peyton, restart the site service to load the updated host code.

## Storage and backup

The default limit is 10,000 record IDs per site. This can differ from the 1,024 IDs available in a local preview or Spacefast site. Configure 1,024 to 100,000 at initialization. Archived records count. Each record write allows 8 KiB and uses a revision check. The separate 24 KiB state document keeps three previous versions. The host supports atomic single-record changes. It has no cross-record transactions, replication or automatic failover. Put the database on local persistent storage and keep all files outside the app's public web directory.

Site data is separate from the coordinator backup. Keep the private registry `/var/lib/peyton-sites/.bindings` with your site backups. Stop all sync timers and their services before copying that directory. Preserve its owner and permissions. Recovery to the original paths needs the matching registry. A missing or mismatched registration prevents automatic reassignment. To take a consistent snapshot while the app is running and verify it in a new private directory, use

```sh
app backup "$site" /var/lib/peyton-sites/notes-backup-01
app restore /var/lib/peyton-sites/notes-backup-01 /var/lib/peyton-sites/notes-recovered
app status /var/lib/peyton-sites/notes-recovered
```

Only restore trusted snapshots. The destination must be new. A snapshot holds plaintext data, release assets and tracking metadata. Store encrypted copies off the guest and preserve private owner permissions. Restore generates a new owner key and clears all sessions and member grants. To switch, stop the sync timer, sync service and site service, retain the original directory, move the verified recovery directory to the original path and restart the site service. Verify the app and reissue access before restarting the timer. The timer may publish newer deliveries once resumed.

## Deploy an existing static build independently

An unbound site can serve an existing Peyton web delivery without an automatic project link. Use a new directory under a private parent owned by the account running the commands. Node 26 and Gitleaks are included in the guest install. For this standalone example the listener runs in the foreground.

```sh
app init /var/lib/peyton-sites/feedback https://feedback.example.com 50000
app deploy /var/lib/peyton-sites/feedback /absolute/path/to/Build/web
app serve /var/lib/peyton-sites/feedback 4322
```

Deploy only reviewed static files. The CLI captures up to 1,000 files and 8 MiB from the web root, rejects links and unsupported files, scans the captured bytes and requires a nonempty index.html. A direct deploy has no Peyton test receipt. Bound sites refuse direct uploads. Each deployment stores its own immutable assets and keeps the previous release.

Apps must explicitly use the hosted API for shared storage. Deploying a local-only app leaves its existing storage choices intact. The browser contract matches the protected hosted app API, including `/api/access`, `/api/state` and `/api/records`. Read the actual capacity from `GET /api/records`, paginate until `next` is null, and treat HTTP 409 as a stale edit. An existing cloud site's database and members do not transfer automatically.
