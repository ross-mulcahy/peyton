# Host a Peyton app on a Debian guest

Peyton can run a finished web app on the [Proxmox coordinator](PROXMOX.md) while your Mac is off. Each site has a loopback listener, its own database and a dedicated HTTPS origin. SQLite is the default. [PostgreSQL](#postgresql) is available for application data. A systemd timer checks for new verified deliveries every minute. The app keeps serving its current release while Peyton builds an update.

## Reserve a site before starting a project

1. Choose a dedicated HTTPS hostname for each app. Sites on different ports of one hostname would share browser cookies. Use this mode only when any future self-hosted project can safely appear at any of the available addresses. Anyone who can reach the site can download its HTML and assets. The SQL data requires sign-in.
2. As root in the Debian guest, run the command below once per address, before starting the goal. The arguments specify the unique site name, canonical HTTPS origin without a trailing slash, `auto`, unused local port and optional record capacity. To bind a specific existing self-hosted project instead, replace `auto` with its original project UUID from `/var/lib/peyton/builds/`.

```sh
bash /opt/peyton/current/scripts/proxmox/site.sh notes https://notes.example.com auto 4320 25000
systemctl status peyton-site-notes.service peyton-sync-notes.timer peyton-backup-notes.timer
journalctl -u peyton-sync-notes.service -n 25
```

3. Configure an HTTPS proxy on the same VM. Forward only this hostname to the site port, preserve the Host header, disable caching and keep the coordinator port 4311 private. A private DNS name and trusted internal certificate work for a LAN. For example, a Caddy site block for a domain you control is

```
notes.example.com {
    reverse_proxy 127.0.0.1:4320
}
```

4. On the coordinator, start a **Personal** goal and select **Self-hosted web app · private SQL on your server**. Only this mode supports automatic publication to your guest. A local-only build, a public cloud goal, a restored project or a Work project is ineligible. Each automatic timer claims the oldest unclaimed eligible root that was created after registration and has a finished delivery. A failed or cancelled goal without a delivery leaves the address available. Claims are exclusive across sites. The order in which the timers run determines which hostname is assigned. A project that predates all available slots needs an explicit UUID binding.
5. Once the first delivery finishes, verify that `https://notes.example.com/api/health` returns the active release hash and anonymous `/api/state` returns HTTP 401. A waiting project can be registered before delivery. The host returns HTTP 503 for the app and data API until a verified release exists. Sign in using the owner command below. This manual setup leaves DNS, firewall and certificates to the operator.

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

Manual rollback swaps the active and previous web releases atomically, retaining data, revision counters and memberships. It also pauses automatic publication so the next timer tick cannot undo the rollback. Run rollback again to reactivate the latest tracked release and resume automatic updates. After upgrading Peyton, restart the site service to load the updated host code.

## Automatic web recovery

New sites created by `site.sh` have a separate recovery timer. On an existing site, upgrade the coordinator, restart the site service, then as root run the following. Substitute the site directory name and the exact loopback port. The timer checks again roughly 90 seconds after each completed probe.

```sh
bash /opt/peyton/current/scripts/proxmox/recover.sh notes 4320
systemctl start peyton-recover-notes.service
journalctl -u peyton-recover-notes.service -n 10
app status "$site"
```

The service checks SQL access, the live release hash, anonymous records rejection and the exact entry document on loopback. It opens a disposable, sandboxed Chromium session with the immutable release files. Requests are intercepted in memory. The browser has no production login or access to records. The smoke check looks for uncaught JavaScript errors, missing scripts and an empty page at startup. It cannot certify signed-in workflows, public DNS or TLS. A release must render a meaningful signed-out page in that short check. For apps with intentionally blank or delayed startup, disable recovery with `systemctl disable --now peyton-recover-notes.timer` and wait for any active check to finish.

A healthy check qualifies the current release as a fallback for future deployments. The host retains that fallback even if another deployment arrives before its replacement passes. The first matching failure is marked `suspect`. A second consecutive failure of the same kind on the same release within ten minutes triggers a fresh browser check of the proven predecessor. Only if the predecessor passes, the live service and database still respond correctly and the release has not switched does the host atomically roll back the web assets. Records, sessions, memberships and revisions stay in place. A manual rollback takes precedence. Without a safe fallback the check reports `blocked`. Infrastructure errors report `unavailable` and interrupt the failure streak. No release is promoted on that evidence.

After automatic rollback, `app status "$site"` shows the failed release in `recovery.failed`. The timer can resume reporting healthy while retaining the incident. A bound site keeps the failed project's tracking receipt so a verified correction can advance from that delivery. The sync timer refuses to republish the same failed web bytes. A verified descendant can supply a corrected bundle. Unbound standalone sites need a direct deployment for the next update. To trigger one check outside the timer, run `app recover "$site" 4320` as the service account.

### Repair and redeployment

On a bound site, the sync service scans a verified successor and stages its static files in the private site database. The recovery service can inspect this candidate without reading the coordinator workspace. A failed startup check leaves the current release serving and marks the candidate as held. A different verified successor may replace it. A check that cannot run leaves the candidate pending.

On the next sync, promotion requires matching files, project lineage, delivery receipt, unchanged site state and a browser pass less than five minutes old. Interrupted checks and infrastructure failures delay promotion. After the switch the recovery timer must record two consecutive healthy checks within five minutes. Home reports the production outcome separately from the isolated journey replay. The guest remembers up to eight failed release hashes across automatic repairs. Portable site backups omit staged files and recovery evidence. Keep the sync and recovery timers running together.

## Ongoing project maintenance

On Home, use **Enable maintenance** for an existing Personal self-hosted goal, or leave **Maintain this app after delivery** checked when starting a new one. API clients can include `"care": true` on new Personal self-hosted goals. Keep the coordinator running with a signed-in subscription provider and independent review enabled. The project keeps its policy across a single verified sequence of updates. A fork or broken chain suspends automatic selection.

- Every 30 seconds the unpaused coordinator considers one due project when capacity permits. It replays the desktop and mobile journey about every six hours against a fresh copy of the verified build with isolated data. A failed interaction must recur at the same step after at least a minute. Browser setup failures and invalid receipts do not start repairs.
- On the same guest, fresh site recovery reports can trigger a repair after automatic rollback or repeated release-specific failures without a usable fallback. Reports must match the site binding, project, run and delivery fingerprint. The coordinator never copies production records or raw browser messages into the worker request. A manual rollback pauses publication.
- **Plan improvement** queues up to five distinct requests of up to 1,000 characters each. A confirmed production incident takes priority. Pending requests follow verified maintenance successors. A separate superseding revision invalidates stale requests. **Pause maintenance** retains the queue and prevents new automatic builds. It leaves running jobs and the separate web recovery timer alone.
- After a passing journey Peyton also looks for horizontal overflow at multiple sampled steps, a reload without a subsequent assertion, and recurring failed tests, browser checks or independent reviews on the delivered revision. It uses fixed task descriptions and aggregate evidence. These tasks run after owner requests. Dismissal or an automatic attempt retires that quality category for the project family. Home records whether the follow-up met its measured target, such as a new passing test or removal of overflow.
- Each family can start one automatic maintenance build and one separate production repair per rolling 24 hours. Each uses the subscription with a 20-minute budget and a budget of up to two million tokens. A running model turn can exceed the remaining token budget. Reservations survive restarts and a failed launch can consume one. Each incident gets at most one automatic repair attempt for that delivery.
- Upgrading retains existing maintenance choices and converts a pending single brief to a queue entry. Enabled projects gain the separate incident allowance and automatic quality tasks. Existing deployments need both site timers on the updated coordinator for automatic repair promotion.
- Home shows the latest status and up to twelve recent maintenance events. Isolated checks alone cannot confirm the live site. A passing startup probe cannot verify authenticated workflows or an external route.

### Sharing workers across projects

Personal Home shows the host's current ticket worker capacity and the coordinator's remaining automatic turns. Each rolling 24-hour window allows up to four ordinary builds sharing six million reserved tokens, two additional production repairs of up to two million tokens each, and six planning turns. The existing per-family limits also apply. A reservation counts even when a family is subsequently paused or handed off. Older reservations without an amount count as two million. These figures measure reserved capacity. A model can finish over budget.

Up to four independent managed Personal projects can build at once, subject to current worker capacity. This covers new self-hosted goals created with maintenance enabled and automatic follow-ups with a verified predecessor. Each family keeps one slot between tickets. A single final delivery check may run alongside other families’ work. Manual goals, Work projects, backups and restores remain exclusive. When a project cannot be verified as independent, it cannot share dispatch.

[Private SSH guests](DISTRIBUTED.md) can take managed coding turns and free space for other tickets. Worker allowances include configured guests outside backoff, up to 16 total. A new turn always requires a free coordinator slot until it is handed to a guest.

Each new goal keeps its requested budget. For maintenance, divide available workers by the number of enabled families, up to four shares, rounding up. A project with four or more families on the host receives up to 1.5 million tokens. A repair can use all available workers. The scheduler checks host pressure and each project's grant before dispatch. Independent tickets may run together. Managed builds omit the optional second coder on the same ticket so all workers count against capacity.

Confirmed incidents come first, followed by recovery confirmation, recurring journey failures, owner requests and other work. Within a group, projects that have waited longest since their last turn go first. Unspent work stays queued when a limit is reached. Site monitoring continues independently. These limits apply to automatic maintenance on this coordinator. They do not pool separate machines, manual goals or provider accounts.

### Feature roadmaps

The new Personal self-hosted goal form enables maintenance, roadmap planning and automatic renewal by default. Existing projects keep their previous policy. Turn on **Renew roadmap automatically** to continue an existing roadmap. API clients opt in with `care: true`, `roadmap: true` and `continuous: true` at creation. For an existing delivery POST `{ "projectId": "...", "enabled": true, "roadmap": true, "continuous": true }` to `/api/goals/care`. Send `continuous: false` to finish just the current cycle.

After a healthy replay, Peyton can plan up to three independent features. The subscription planner receives the original goal, recent verified ticket titles and acceptance excerpts, queued and retired titles, fixed labels for likely existing controls, and aggregate save and workflow evidence when available. It receives no tools, project folder or production records. Keep private data out of goals and tickets. Control detection is heuristic. It can miss a duplicate or skip a useful extension. Explicit requests bypass that filter.

- Each family gets one planning turn per rolling day, with a three-minute timeout and a 100,000-token allowance. A failed or interrupted turn retains its reservation. An unsigned coordinator waits for provider sign-in. Usage is checked after the turn.
- The highest-ranked remaining feature can start automatically under the ordinary maintenance allowance. Verification records a changed web tree, additional passing tests and a successful journey. Review and these checks cannot prove end-user value or cover every new interaction.
- With renewal enabled the next cycle can start automatically after the queue clears and the allowance renews. Consecutive failed or empty cycles wait one, two, four and then seven days. A productive cycle resets that delay. An idle coordinator checks eligibility periodically. A due date is the earliest opportunity.
- Pausing maintenance preserves the queue. Turning off planning removes pending automatic proposals. Without renewal, **Plan next features** requests another cycle when eligible. API clients can include `renew: true` with the enabled roadmap settings. Monitoring and repairs continue separately.

### Measuring save outcomes

Managed sites count authorised, successful saves and archives, revision conflicts and capacity failures. These are HTTP outcomes of writes to state and record endpoints. The site stores counts by UTC date and release in its own SQLite control database. It records no identities, cookies, record keys, bodies or event stream for this measurement. On new day or release insertion, cleanup keeps up to fourteen UTC dates for the current and previous releases. Idle sites can retain older buckets, which the reader ignores. Standalone sites do not contribute. The application stores aggregate summaries in maintenance state. Portable ownership excludes site counters.

The coordinator uses a recent healthy report matching the bound delivery. It compares up to seven UTC dates ending today against up to seven ending with the predecessor's last activity within the fourteen-day window. Each needs five attempts. A gain or loss of at least ten percentage points is shown as improved or declined. Smaller changes are stable. Fewer samples, ambiguous releases and mismatched predecessors cannot confirm an outcome. These are site-wide attempts. A browser can still be running a previous version. The comparison does not establish feature adoption, user counts or causation.

At least two conflicts among five or more attempts, with a conflict rate of 20% or above, can focus a planning turn on one safer editing workflow. Under continuous renewal a due planning turn can put this work ahead of one or two remaining features without losing them. Incidents, explicit requests and quality work keep priority. Peyton rechecks the signal before launch and retires unsupported targets. If the site is unavailable it can wait up to seven days. It can start at most one targeted feature per seven days. After verified delivery it waits for a comparison against the intended predecessor before starting more discretionary features. Superseded or unmeasurable results close as inconclusive after replacement or seven days. The next planner receives the result.

### Following outcomes over time

For seven days after assessing a targeted delivery, Peyton can revise its comparison as more observations arrive on the same release. The previous release hash and baseline counts must still match. Home retains up to 14 observations, replacing same-day readings for the same feature. These rolling comparisons overlap. Do not sum them.

A stable or declining result prompts a different approach if the issue persists and the normal cooldown expires. A second such release addressing that objective pauses it for 28 days. Improvement clears the restriction. Other objectives, owner requests and repairs remain eligible. The planner uses aggregate history and filters proposals using their descriptions. Wording can affect what it recognises. A managed handoff retains the scheduling restriction and excludes site counters and observation history.

### Watching a release over several weeks

With automatic renewal enabled, Peyton also watches for problems that develop after the original comparison ends. A healthy release can establish its own reference for saves, editor completion and lookup recovery. Each workflow needs 20 attempts in a seven-date window with at least two active UTC dates in the corresponding site counters. The editor and lookup counts share the same activity dates. Peyton checks each workflow again using a separate seven-date window. Frequent polls and restarts cannot count the same week twice.

One drop of at least ten percentage points starts a watch. A second consecutive week at least ten points below the same reference confirms a sustained decline. A missed window breaks the streak. A return within ten points of the reference counts as recovery from that decline. These checks describe observed use and cannot establish the cause. The earliest sustained decline is two weeks after the reference sample.

A sustained decline can move an eligible workflow ahead of competing features and bring a delayed planning turn forward once during that decline. Peyton reserves the turn before contacting the planner. Daily limits, pauses, targeted change spacing and portfolio budgets still apply. The live workflow must still qualify on its own through repeated conflicts, editing friction or unresolved empty results. Peyton rechecks the target before accepting a plan and before starting work. Repairs, explicit requests and quality work retain priority.

When a sustained decline still qualifies at launch, Peyton gives the resulting change seven days of observation from its first verified assessment. With continuous renewal enabled, the coordinator defers discretionary features and architectural work through that deadline, even when the first few attempts look promising. Health checks, repairs, owner requests and quality corrections continue. Home shows the deadline. Restarting the coordinator keeps the original date.

After that week a flat or declining result can put a different approach ahead of ordinary work. Both releases need at least 20 attempts across two active days each. The same issue must still qualify and the comparison must still show a missed target on the same baseline. A sustained decline or damage to another workflow takes precedence. The alternative gets its own observation week. A second miss pauses that target under the usual 28-day policy.

Peyton checks the comparison again before starting the alternative. If the rate improves, the baseline changes or the sample shrinks, the queued alternative loses its support. Newly planned targeted proposals are also bound locally to the project, run and delivery that supplied the evidence. A replacement release retires them even when its counters show a similar problem. A managed handoff omits these local bindings and the observation deadline. The receiving coordinator checks its own live counters before starting targeted work.

The coordinator saves only the current reference and latest checkpoint for each workflow alongside the delivery identity and reservation. A different project, run or delivery starts fresh. References expire after 90 UTC dates. Home hides a checkpoint once the next window is due without fresh evidence. Managed handoffs omit this local state.

### Comparing targeted releases

Home keeps the latest assessment for up to 12 targeted releases in the past 90 days. An updated observation replaces the previous assessment for that release. A reversal remains visible even if the latest sample changes direction again. The detailed rolling observations stay separate.

Peyton considers the sample large enough for comparisons across releases when the new and previous versions each have at least 20 observations over at least two active days. These minimums do not establish that the feature caused the change. A second workflow that meets the same thresholds and falls by at least 10 percentage points can trigger a rethink even if the target improved. If that decline persists and still meets the usual eligibility rules, the next planning cycle can prioritise it.

Two consecutive weak results on distinct releases for the same target can trigger the pause even after the earlier rethink window ends. This longer comparison requires both samples to meet the minimums. Peyton checks proposed acceptance criteria against a local fingerprint of unsuccessful approaches so a changed title alone cannot bring one back. The planner receives aggregate labels, changes and warning flags. Ownership transfers omit the local journal and fingerprints.

### Measuring workflow friction

On a managed release the host adds a same-origin observer to compatible signed-in entry pages. It recognises common editor actions and controls through fixed test IDs and HTML attributes. The site counts page views with create, edit, search, filter, refresh or inspect activity once per category per page. The denominator is pages with a recognised interaction. Unrecognised controls, delayed editors, navigation and interrupted requests can leave gaps. These counts cannot identify individual users or establish adoption of an arbitrary feature.

The observer counts editor exits, including explicit discards, closures following submit and exits after validation errors or retries. A closure after submit is an indication of completion. Check save outcomes separately for persistence. At least five exits with at least two showing friction and a friction rate of 20% can focus planning on recovering from errors. Save conflicts take precedence. Peyton also counts corrections and retries that lead to a completed edit. These groups can overlap.

A search or filter session can include multiple inputs before opening an editor, navigating or leaving. The observer checks for a visible empty state 450 milliseconds after input and records a return to results. It counts subsequent editor exits and completions separately. If two or more sessions out of at least five end without results and represent at least 20% of sessions, the planner can target search recovery after considering save conflicts and editor friction. The comparison measures the proportion of sessions that avoided or recovered from empty results. All targets share the seven-day cooldown, predecessor rules and comparison thresholds above.

The observer sends a release digest and a fixed action code to the same site, up to 128 events per page and 4,096 counted events per release per UTC day. It reads no field content. The site keeps aggregate counts with the same window and cleanup as saves. The planner receives only the defined counters and outcome summaries. Signed-in clients could misreport activity. These signals can prioritise already authorised work but cannot change access, budgets or verification. Anonymous probes and isolated journey replays do not contribute. Updating the managed site service enables this measurement on existing compatible releases.

### Architectural maintenance

After a healthy replay, continuous renewal can prioritise an extraction before ordinary features. Requested work, quality fixes and targeted workflow changes take priority. Peyton parses up to eight of the largest eligible top-level web JavaScript modules of at most 256 KiB. For single-module extractions the source must be at least 4 KiB with two awaited operations.

Peyton also compares pairs of modules with at least 1 KiB each and 40 statements and declarations combined. It looks for a repeated early input check using an anchored regular expression or an identical private single-argument transformation. A shared implementation must be tested separately and imported by both modules. Peyton verifies the relevant calls, checks syntax fingerprints outside the allowed edits and requires the combined caller size to shrink. This analysis covers a limited set of top-level JavaScript declarations. It cannot establish arbitrary semantic equivalence.

- **UI logic** requires at least 180 statements and declarations, 12 functions and two DOM calls. The new module needs at least 15 statements and declarations.
- **Validation** targets network clients without DOM calls, with at least 80 statements and declarations, six functions and six guards. Move at least three guards into a synchronous module with at least ten statements and declarations, free of network and host access.
- **Shared errors** take priority when another module imports only an error type from such a client. Move the class into a separate module, re-export the same binding from the client, change only the consumer's import path and exercise the constructor in a new test. The client must shrink. This change can be smaller than the other extractions.

For UI and validation extractions both modules must fit within 90% of the original count. The original module and an additional test file must directly call the same named import. All extractions require a dependency-free module. Only the original module, the new module, its test, README and any specified consumer may change. The existing suite and journey must remain intact, the passing count must increase and the build must pass independent review and clean checks. Static evidence alone cannot prove runtime reachability or general design quality.

A successful extraction sets a size baseline that follows the build into a starter or handoff. Wait a week between extractions and require at least 25% growth before repeating the same kind. Legacy baselines apply to UI extraction. A dismissed or unconfirmed attempt retires the category for the family. Existing projects keep their maintenance policy. A host upgrade installs the locked parser dependency through the usual production dependency installation.

### Restructuring during execution

Peyton can add a prerequisite to an eligible single-ticket roadmap feature or a large ticket with more than eight sequentially labelled criteria. After two failed builds on a subsequently verified direct dependency, the scheduler can insert a regression test ticket before untouched intermediate or final work. This applies to sequential plans and explicit dependency graphs. Eligible siblings with the same direct dependencies can share a check. Replanning waits for a boundary with no active or partly executed tickets. It preserves completed reviews, original integration criteria and downstream joins. Assigned parallel, concurrent and risk-first work stays intact.

Additions need room for at least one minute and 100,000 tokens per pending ticket, within four splits and 64 tickets in total. Each prerequisite must increase the test count and pass independent review. A restart reuses the recorded graph and completed evidence.

## Moving project ownership

Use this offline procedure between trusted coordinators running the same release. It transfers a finished Personal self-hosted Node web project. Select the unique latest verified version after any follow-up assessment and production recovery finish. Back up both coordinators and allow queued and running work to finish before stopping their services. Run as each workspace owner from the matching Peyton source directory. Use canonical paths, Node 26, Chromium and Gitleaks. Each workspace must already contain `data/peyton.sqlite`. Set `PEYTON_BUILDS` to the actual builds directory when it differs from `WORKSPACE/builds`, for example `"$HOME/Peyton Builds"` on macOS.

1. On the destination run `node scripts/project-ownership.mjs target WORKSPACE` to obtain its persistent coordinator UUID.
2. On the source run `node scripts/project-ownership.mjs send WORKSPACE PROJECT_UUID TARGET_UUID NEW_DIRECTORY`. Successful export marks the source family handed off, stops new feedback and automatic development there and blocks subsequent site sync. The previous installation can still serve traffic. Keep the SHA-256 printed by this command independently. Retry to the same target in another new directory if the files are lost.
3. Securely transfer the entire private directory, preserving file modes and assigning ownership to the receiving account. The manifest contains goals, recent ticket summaries, pending requests, feature priorities, outcomes and daily reservations. Treat it and the app source as confidential. Secret scans cannot guarantee the absence of sensitive content. Authenticate the sender and digest separately. Import runs application tests. Only import code you trust.
4. On the destination run `node scripts/project-ownership.mjs receive WORKSPACE DIRECTORY SHA256`. Peyton checks identity, digest and file inventory, scans for secrets and reruns the tests and desktop and mobile journeys on a disposable copy. It rejects duplicates and activates the new root only after success. Resolve failed checks before retrying. Keep the original offline if recovering a pre-transfer backup. The handoff assumes unique workspaces and cannot arbitrate cloned or reverted databases.
5. The operator must explicitly bind the imported project UUID using the site installation procedure. Automatic slots skip imported roots. Migrate site data, DNS and TLS separately before traffic cutover. Restart the coordinators with their own credentials. The receiving account needs a subscription login and enabled review for future coding.

The original retains full local history. Transfers exclude workspace databases, raw logs, deployment grants, login sessions, site records and provider settings. A separate `starter WORKSPACE PROJECT_UUID NEW_DIRECTORY` export creates a reusable example without moving ownership or exporting the maintenance queue. Use `adopt WORKSPACE DIRECTORY SHA256` for a new independent project with care off, `adopt-care` for maintenance `adopt-roadmap` for maintenance plus a single planning cycle, or `adopt-continuous` for automatic renewal. A targeted transfer preserves renewal choices, backoff and reservations. The receiving site must supply fresh measurement evidence. Starter adoption starts with fresh allowances. Use the targeted transfer to move ongoing work.

## Adding optional fields to existing records

During a self-hosted update, Peyton can evolve a collection and its client together. The build declares new optional fields in the public asset `web/peyton.records.json`. This example adds two fields to a collection named `assets`.

```json
{
  "version": 1,
  "collections": {
    "assets": {
      "serviceOwner": "",
      "verified": false
    }
  }
}
```

Only declare new fields. Use an empty string, `false` or `0` for text, boolean or numeric defaults respectively. Field names start with a lowercase ASCII letter and contain only ASCII letters and digits, up to 32 characters. Avoid prototype names. Use existing collection identifiers. Allow up to 16 collections, 16 fields per collection and 64 fields total within 4 KiB. Keep previous declarations unchanged. The declarations contain only public metadata and travel with the verified web files.

Peyton checks the manifest during final ticket verification, before delivery and during release activation. For Node projects, the integrated build must reference each added key in the updated web client and changed tests, or consume the manifest dynamically. These references complement the ordinary regression, browser and review checks. The authenticated record API supplies missing defaults for individual records, pages and archives without rewriting stored rows or advancing revisions. Existing data takes precedence. Writers should send the declared type, preserve other fields and handle conflicts using the existing revision. Set a field back to its default explicitly to clear it. An edit that omits a declared field keeps its saved value. Undeclared fields still follow replacement semantics. The host rejects a merged record over 8 KiB.

The site stores the list of protected fields in its SQLite control database alongside the release pointers, including for PostgreSQL sites. Activation commits both changes together. An app rollback restores the old release's defaults and keeps saved additions through older client edits. The `recordFields` section of site status reports counts including retained fields. Portable site backups preserve these protections. Upgrade the site service before deploying the first such build and keep it upgraded during app rollbacks. This feature covers self-hosted record collections and their local previews. Version 1 keeps the original types. Version 2 supports reversible field aliases. Version 3 can link records to existing IDs in other collections. Healthy monitoring cycles can fill missing defaults in batches of up to 64 records, including archives. See [record evolution](RECORD_EVOLUTION.md) for examples, upgrade order and restart behaviour. The document API is unchanged. The host does not run generated SQL or perform destructive migrations.

## Storage and backup

The default limit is 10,000 record IDs per site. This can differ from the 1,024 IDs available in a local preview or Spacefast site. Configure 1,024 to 100,000 at initialization. Archived records count. Each record write allows 8 KiB and uses a revision check. The separate 24 KiB state document keeps three previous versions. The host supports atomic single-record changes. It has no cross-record transactions, replication or automatic failover. Put the database on local persistent storage and keep all files outside the app's public web directory.

### Scheduled restore checks

New coordinator sites automatically get a separate backup timer. After a first delivery it checks at boot and hourly, aiming for one verified recovery point per UTC day. Missed runs catch up after a restart. To add the timer to an existing site, run the first command as root on the upgraded coordinator. The other commands request an immediate check and show the result.

```sh
bash /opt/peyton/current/scripts/proxmox/site-backup.sh notes
systemctl start peyton-backup-notes.service
journalctl -u peyton-backup-notes.service -n 10
```

Each run exports the site's SQLite or PostgreSQL data to a portable SQLite file and restores it in a disposable private directory. Peyton compares the release, state history, records and archives, then opens the restored site and checks its database. It leaves the live site and its access grants in place. A failed check leaves earlier recovery points available and the timer retries. The journal and each successful point's `verified.json` identify the time, release, storage backend, state revision, record count and file checksum without recording customer content.

The private directory `/var/backups/peyton-sites/notes` holds the latest seven verified points for the current site identity. Rotation skips damaged, modified and unrecognized copies. Allow space for the retained copies, the new snapshot and a temporary restore. Reserve at least 512 MiB of additional free space. These plaintext snapshots share the guest's failure risk. Keep encrypted off-host copies of completed `verified-*` directories and the registry below. Ignore temporary `.drill-*` directories. This check by itself never replaces the live database.

### PostgreSQL outage recovery

After a verified PostgreSQL backup, the timer also checks database access hourly, even on days when a backup already succeeded. If reading the database fails, the site owner still matches and the release has not changed, it restores the latest matching verified point as an offline SQLite site under `standby-verified-…` in the same private backup directory. It compares all saved revisions and archived records, checks the active release, rotates the owner key and leaves sessions and member grants behind. It checks the standby again on subsequent failures. An altered standby is preserved. Unchanged standbys rotate with their original recovery point. Allow space for an extra copy per affected point.

The service records the backup identifier and date in the journal and keeps reporting failure until the live database is available again. The standby never receives live requests. It can be older than the last successful write. Before any manual switch, stop all writers, preserve the original database, check for newer writes, reconcile differences and confirm the release and data. A standby does not protect against loss of the guest or its storage.

### Manual backup and recovery

Site data is separate from the coordinator backup. Keep the private registry `/var/lib/peyton-sites/.bindings` with your site backups. Stop all sync timers and their services before copying that directory. Preserve its owner and permissions. Recovery to the original paths needs the matching registry. To use a scheduled point, skip the first command below and use a private copy of the selected `verified-*` directory as the source for `app restore`. To take a fresh snapshot while the app is running and verify it in a new private directory, use

```sh
app backup "$site" /var/lib/peyton-sites/notes-backup-01
app restore /var/lib/peyton-sites/notes-backup-01 /var/lib/peyton-sites/notes-recovered
app status /var/lib/peyton-sites/notes-recovered
```

Only restore trusted snapshots. The destination must be new. A snapshot holds plaintext data, release assets and tracking metadata. Store encrypted copies off the guest and preserve private owner permissions. Restore generates a new owner key and clears all sessions and member grants. To switch, stop the backup, sync and recovery timers, their services and the site service. Retain the original directory, move the verified recovery directory to the original path and restart the site service. Verify the app and reissue access before restarting the timers. A restore clears recovery history, so a new healthy check is required to establish a fallback. The sync timer may publish newer deliveries once resumed.

## PostgreSQL

The optional PostgreSQL backend stores the state document, its revision history, records and archives. Release assets, binding metadata and access grants stay in the private SQLite control file on the same VM. Application limits and the browser API stay the same. Each data mutation takes a transaction lock on the site's identity row, checks the revision and commits before returning success. Different sites use separate databases. This mode targets a dedicated coordinator with a local PostgreSQL cluster using peer authentication on `/var/run/postgresql` port 5432. It does not expose a database port, accept database URLs or manage replicas.

For a new [public pool](INGRESS.md), install PostgreSQL and use `bash /opt/peyton/current/scripts/proxmox/postgres.sh 2` as root on a fresh dedicated PostgreSQL 17 cluster. Replace 2 with the configured slot count. This creates a nonadministrative role and one database per slot. It refuses to modify an existing role or pool. If provisioning stops midway, inspect the existing role and databases first. Create only the remaining missing databases manually, revoke public access and confirm peer login to each before starting sites.

For manual setup on a new Debian coordinator install the server and create the unprivileged login once. On an existing server first verify that the role is dedicated to Peyton and has no administrative privileges. For each new site create a fresh database. Use the prefix `peyton_` followed by a lowercase letter and up to 54 lowercase letters, digits or underscores.

```sh
apt-get install postgresql
runuser -u postgres -- createuser --no-createdb --no-createrole --no-superuser peyton
runuser -u postgres -- createdb -O peyton peyton_notes
runuser -u peyton -- psql -X -h /var/run/postgresql -d peyton_notes -c 'SELECT current_user'
```

For a **new site**, replace the manual provisioning command above with the following. The host migrates the empty site before it can accept deliveries. For a managed ingress pool, prepare one database per slot using `peyton_edge_1`, `peyton_edge_2` and so on, then enable `postgres` in the pool configuration.

```sh
PEYTON_SITE_POSTGRES=peyton_notes bash /opt/peyton/current/scripts/proxmox/site.sh notes https://notes.example.com auto 4320 25000
```

For an **existing manually provisioned site**, use the `app` function above. Stop all writers first. Check each command before continuing and compare the record count, state revision and active hash before restarting. The final status must identify the expected database under `postgres`.

```sh
systemctl stop peyton-backup-notes.timer peyton-backup-notes.service peyton-recover-notes.timer peyton-recover-notes.service peyton-sync-notes.timer peyton-sync-notes.service peyton-site-notes.service
app status "$site"
app backup "$site" /var/lib/peyton-sites/notes-before-pg
app postgres "$site" peyton_notes
app status "$site"
systemctl start peyton-site-notes.service peyton-sync-notes.timer peyton-recover-notes.timer peyton-backup-notes.timer
```

Migration imports the product rows in bounded batches inside one PostgreSQL transaction, verifies the inventories and then commits the SQLite switch. It refuses to overwrite an existing `peyton` schema. If interrupted, inspect `app status` with writers still stopped. A site reporting SQLite retains the authoritative local rows. If PostgreSQL committed before the local switch, retain that unused database for inspection and retry with a fresh one. A site reporting PostgreSQL requires its matching server. Missing or incompatible storage stops data access and release promotion.

**Recovery.** The same `app backup` command exports a portable SQLite snapshot including PostgreSQL product data. Use a fresh path for each successful snapshot and verify it with `app restore` and `app status`. The control file alone cannot restore the app. A web release rollback leaves the current database in place. To return to SQLite, stop writers, take a **current** portable backup and follow the restore procedure above. Restores revoke existing access. To resume on PostgreSQL, migrate the restored site into another fresh database before serving it. Never replay a pre-migration snapshot over newer data. Keep separate database and VM backups for infrastructure recovery.

## Deploy an existing static build independently

An unbound site can serve an existing Peyton web delivery without an automatic project link. Use a new directory under a private parent owned by the account running the commands. Node 26 and Gitleaks are included in the guest install. For this standalone example the listener runs in the foreground.

```sh
app init /var/lib/peyton-sites/feedback https://feedback.example.com 50000
app deploy /var/lib/peyton-sites/feedback /absolute/path/to/Build/web
app serve /var/lib/peyton-sites/feedback 4322
```

Deploy only reviewed static files. The CLI captures up to 1,000 files and 8 MiB from the web root, rejects links and unsupported files, scans the captured bytes and requires a nonempty index.html. A direct deploy has no Peyton test receipt. Bound sites refuse direct uploads. Each deployment stores its own immutable assets and keeps the previous release.

Apps must explicitly use the hosted API for shared storage. Deploying a local-only app leaves its existing storage choices intact. The browser contract matches the protected hosted app API, including `/api/access`, `/api/state` and `/api/records`. Read the actual capacity from `GET /api/records`, paginate until `next` is null, and treat HTTP 409 as a stale edit. An existing cloud site's database and members do not transfer automatically.

## Optional monitoring

A dedicated private dashboard can read `GET /api/observations`. Monitoring is off by default. Local previews and unconfigured sites return `{"enabled":false}`. On a configured site **every signed-in member**, including viewers, and scripts served by that site can read the feed. Keep this site private, review its code and disable monitoring before reassigning its hostname or directory. Use a separate audit-only token scoped to the intended resources. Never reuse the worker broker token.

For a site at `/var/lib/peyton-sites/deck`, run these commands as root on the coordinator. Substitute the exact site directory name (1–21 lowercase letters, digits or hyphens starting with a letter), HTTPS origin and local site port. Each service entry names a local Peyton health endpoint. Only loopback is contacted for these probes. Use an empty service list for host metrics alone.

```sh
install -d -m 700 /etc/peyton-observe-deck
(umask 077
cat >/etc/peyton-observe-deck/config.json <<'JSON'
{
  "origin": "https://deck.example.test",
  "services": [{ "name": "Deck", "host": "deck.example.test", "port": 4326 }]
}
JSON
)
bash /opt/peyton/current/scripts/proxmox/observe.sh deck
systemctl status peyton-observe-deck.timer
```

For Proxmox inventory add a top-level `"cluster": "https://pve.example.test:8006"` to the configuration. Put the matching private CA certificate in `ca.pem` and the read-only credential in `token` in the same directory. Use the single-line format `USER@REALM!TOKEN_ID=TOKEN_SECRET` in a private editor. All three files must be root-owned with mode 600. Stop the timer, wait for the service to become inactive and rerun the installer after changes. A separate service account reads the configured credentials through systemd. The browser never supplies a URL or receives the credential.

The timer samples roughly every 45 seconds. The feed includes UTC `asOf`, host CPU, memory and filesystem percentages, local service latency and release hashes, and active and previous site hashes. A configured cluster adds selected fields from [Proxmox cluster resources](https://github.com/proxmox/pve-manager/blob/master/PVE/API2/Cluster.pm) for visible nodes, QEMU guests, containers and storage. Guest IDs use `qemu-101` or `lxc-102`. Null readings indicate missing metrics. VM disk allocation cannot establish filesystem usage. An unavailable cluster or service is flagged separately. Treat samples older than three minutes as stale. No backup status is inferred.

To disable, run `systemctl disable --now peyton-observe-deck.timer`, wait for the one-shot service to finish, then run `systemctl clean --what=runtime peyton-observe-deck.service` to remove its last snapshot. Revoke any unneeded token.

### When the final review runs short of tokens

A managed follow-up can use its remaining allowance for one independent review without tools if the previous reviewer stopped at the token forecast. Peyton checks the active grant, original mission, latest queue entry, complete change and passing verification. At least 32,000 tokens must remain and the prompt must fit within 1.5 bytes per remaining token. Peyton records the interrupted review and links the new review to it. The original deadline and spend still apply. The reviewer must approve the result before delivery. A rejected review follows the normal correction rules.
