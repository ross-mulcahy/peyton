# Project Git history

Open **Projects → Source control** or use **Source control** on a project board. Grant read and write access to the exact project folder to enable local checkpoints. The desktop needs Git and Gitleaks. To share privately, sign in with the GitHub CLI and enter its username once per project. The app looks for the CLI and scanner in the usual Homebrew locations and also checks `~/.local/bin/gitleaks`.

## History and privacy

Peyton keeps a separate Git database under its data folder in `source-control/<project-id>`. Existing source repositories, remote URLs and staged edits stay separate. Legacy manifest snapshots may continue for existing workers. The new history starts with the current source, including eligible files already edited when connected. It does not import unrelated Git history. Keep a backup of this data directory. A portable workspace export does not grant GitHub access.

Peyton captures supported text source, tests, scripts, documentation and common build manifests. A source checkpoint includes additions, edits, renames, file removals and executable modes. Unsupported formats, ignored files, private settings, personal mail, generated output, Git metadata, project handoffs and symlinks are excluded. Review source before connecting. Automated scans can miss sensitive content in otherwise ordinary code. A suspicious file can hold the branch until you remove it or address the issue. Git history retains old content, so pause sync and rotate credentials if you discover a leak.

**Create private repository & sync** creates a fresh repository in the signed-in personal account. A name collision stops setup. Peyton checks the account, repository ID, name and private visibility before every push. Sync uses HTTPS and the GitHub CLI credential helper. It never imports remote changes or force-pushes. Avoid editing these branches remotely. A divergent branch stops the atomic push and leaves local commits intact.

Peyton checks for changes every 30 seconds when idle. **Sync now** checkpoints the project and open isolated copies and retries pending pushes. Pausing sync retains local checkpoints. Closing the app stops background work. If the folder moves or its identity changes, sync stops.

## Branches and recovery

- **workspace** records the source in the project folder. **peyton/PT-…** records work on each ticket, including attempts that fail. Checkpoints happen at run boundaries and idle scans, so intermediate editor saves can be combined.
- **main** and **development** start at the initial checkpoint, which may be untested. With L4 and local integration enabled, a passing candidate with current ticket verification can advance both together. Independent ticket copies remain available for review. A failed candidate leaves both refs intact. A later group must include earlier changes still awaiting acceptance. A project-wide passing check can promote the project folder when no such changes are pending.
- **Restore source** replaces tracked project source with a selected snapshot and records a new workspace commit. Review the selected version carefully. Restoring a ticket snapshot can replace other project files. Save new edits first and pause queued work. Test the restored version before continuing. This action preserves the index, ticket history, separate ticket copies and stable refs. It cannot undo external actions, recover excluded data or roll back an account or database.

The project’s autonomy level, spending limits, access grants, release permissions and acceptance rules remain in force. GitHub connection does not change those settings.
