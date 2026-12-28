# Evolving self-hosted records

A managed app may need to rename a field or change how the editor represents a value. Version 2 of `web/peyton.records.json` lets the old and new names share a single stored value. This applies to self-hosted record collections backed by SQLite or PostgreSQL and to their in-memory browser preview.

## From an existing declaration to a new editor

Suppose a version 1 app already declares `operatorName` as text and `days` as a number. The new editor calls the operator a team and uses a text input for the day count. Retain the original declarations and add the destination keys and mappings.

```json
{
  "version": 2,
  "collections": {
    "assets": {
      "operatorName": "",
      "team": "",
      "days": 0,
      "dayCount": ""
    }
  },
  "aliases": {
    "assets": {
      "team": "operatorName",
      "dayCount": "days"
    }
  }
}
```

The left side of each mapping is the **new** key. The right side names the **stored** key. On an upgrade the stored key must already be declared in the preceding release. A fresh install can start directly with a version 2 manifest. A pair stays within one collection. Each name may occur in just one pair. Chains, cycles, fan-out and reusing a previously declared independent field as a destination are rejected. Keep previous fields, defaults and mappings unchanged. Version 1 remains supported for additive fields.

Every name in a pair counts toward the [existing limits](SELF_HOSTED_APPS.md#adding-optional-fields-to-existing-records). A version 2 manifest must include at least one pair. For Node projects, check the new names in both the editor and a changed test, or use the manifest dynamically. Exercise reading old records, saving a change and reloading the application.

## Which values round-trip?

Both names use the type of their declared default. The following conversions work in either direction.

| Pair | Accepted values |
| --- | --- |
| Same type | The value is unchanged. |
| Boolean and number | `false` pairs with `0`, `true` with `1`. |
| Boolean and text | `false` pairs with `""`, `true` with `"true"`. |
| Number and text | `0` pairs with `""`. Other safe integers pair with their canonical decimal strings, such as `"-7"`. |

For numeric text, `"0"`, `"007"`, `"1.0"`, whitespace, exponents and values outside the JavaScript safe integer range would make the conversion ambiguous or lossy. The host rejects them. Do not select a narrower representation if legacy clients must still save values outside its range.

## Reading and writing

Reads return both names for individual records, pages and archives, including through an app rollback. Missing values use the corresponding defaults. Reading a record leaves its stored row, revision and archive state unchanged. A separate [backfill](#materializing-defaults-in-batches) can persist missing defaults. A stored `days` value of `7` therefore returns both `days: 7` and `dayCount: "7"`.

Use the latest revision and send just the field the editor understands. Preserve unrelated data. To clear a value send the declared default. Omitting both names preserves the stored value. Each request and merged record still has an 8 KiB limit, so avoid submitting redundant copies of large fields.

- A new record may supply both keys if they agree.
- An existing client that copies the whole response can change one key and leave its counterpart unchanged. The server compares the pair with the submitted revision and stores the edit once under the original name.
- Invalid conversions and contradictory changes return HTTP 400. A stale revision returns HTTP 409. Reload and reconcile before retrying.
- Undeclared fields still follow replacement semantics. The separate state document API is unchanged.

## Activation and recovery

Upgrade the serving process and deployment tools before publishing version 2. Keep the upgraded host running through application rollback. Take a current [portable backup](SELF_HOSTED_APPS.md#storage-and-backup) before deploying.

Peyton checks all affected records, including archives, under the site writer lock before activation. SQLite iterates the inventory and PostgreSQL reads 64 slots at a time. If an undeclared destination already exists in any affected row or a value cannot round-trip, the host keeps the current release and its data. Choose a fresh destination or preserve the previous type. The check can delay saves on a large site.

The site commits the release pointer and field mappings together in its local control database. Activation leaves SQL columns and product rows unchanged. After the release passes health checks, automatic maintenance can persist missing defaults. The site keeps the mappings even after an application rollback to protect clients that still have the newer editor open. The conversion limits continue to apply. Site status reports the retained alias count under `recordFields.aliases`. Portable backups include the mappings. This mechanism provides no destructive column removal, arbitrary SQL execution or rollback of the hosting software.

## Linking records across collections

Version 3 adds optional references to records in the same site. For example, an inventory app can link each virtual machine to its host. The manifest still has a 4 KiB limit. Include an empty `aliases` object if the release has no aliases.

```json
{
  "version": 3,
  "collections": {
    "guests": { "hostId": "", "label": "" },
    "hosts": { "name": "" }
  },
  "aliases": {},
  "references": { "guests": { "hostId": "hosts" } }
}
```

Here `guests.hostId` stores a host record ID. Each reference needs a declared text field with the empty string as its default and a declared target collection. Both ends of an alias pair are reserved for conversion and cannot serve as reference fields. A version 3 manifest must declare at least one reference.

Create the target first. An empty string clears the link and omission on an edit preserves it. A nonempty ID must identify an existing target in the same workspace. Malformed or missing targets produce HTTP 400. A stale revision still produces HTTP 409. Archived targets remain valid because record IDs are permanent and archives preserve history. The constraint makes no claim that a host is still operational. There is no cascade, join API or change to the SQL product columns.

The in-memory preview and both hosted databases check writes. During activation, the host indexes at most one key per record and scans existing values under the site writer lock. This includes archived records, even if a target was created after a referencing record. Invalid links prevent activation. Correct the data through the prior release or use a new field. This full check can delay writes on large sites.

Upgrade the host and deployment tools before publishing version 3. Keep references and their targets in subsequent releases. Constraining an existing field requires the same client and test coverage as adding a new one. Web rollback keeps previously declared relationships in force. Older editors can omit the linked field safely. Portable backups preserve the relationship registry.

## Materializing defaults in batches

All three manifest versions support backfills. Activation continues to expose defaults immediately. On a managed site, each healthy monitoring cycle after the active release has been verified advances one batch of up to 64 records. No model or generated SQL runs. The timer suspends maintenance when a candidate, incident, failed check or manual rollback intervenes.

1. The first batch records the active release and the current end of the append-only slot sequence. New and replacement writes start storing missing defaults for declared fields. Alias destinations remain virtual. Later inserts do not extend the scan.
2. The `preflight` phase checks every original slot, including archives, before applying changes. A type mismatch, invalid payload, lossy conversion or stored record that would exceed 8 KiB blocks the page. Progress shows the zero-based `blockedSlot` and the phase to resume. No private values enter the receipt.
3. The `apply` phase rereads each page under the product writer lock. It fills only absent keys. Concurrent user edits, record IDs, write tags, revision numbers and archive flags are preserved. Each batch commits independently. The stored cursor advances only after a successful transaction.
4. At `complete` the host has checked the original inventory in both phases. New writes continue storing declared defaults until the active release changes. A web switch clears progress, and a rollback leaves any persisted fields and newer user edits intact.

A restart retries the outstanding page. SQLite commits the page and cursor together. PostgreSQL commits a one-row progress receipt in `peyton.backfill_page` alongside the product changes. If the coordinator loses the subsequent SQLite acknowledgement, a retry recovers the committed count without applying the page again. The application still receives its normal save errors if a request exceeds the storage limit. A blocked backfill leaves the site available. Correct the conflicting record or release before the next attempt.

For a manually deployed site, run the following as the site account. Each invocation advances one page. The optional size accepts 1 through 64 and defaults to 64. Use the same command after a restart.

```sh
node scripts/hosted-app.mjs backfill /var/lib/peyton-sites/inventory 64
node scripts/hosted-app.mjs status /var/lib/peyton-sites/inventory
```

Inspect `backfill.phase` in site status. The command returns `idle` when the active release has no declared fields. The `scanned` counter is per phase, `total` is the original inventory size and `updated` counts changed stored rows. Portable backups carry the committed site cursor. Restore into a fresh site using the current host software.
