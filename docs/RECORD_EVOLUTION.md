# Renaming fields and changing their representation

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

Reads return both names for individual records, pages and archives, including through an app rollback. Missing values use the corresponding defaults. This fills in older records at read time while leaving their stored rows, revisions and archive state unchanged. A stored `days` value of `7` therefore returns both `days: 7` and `dayCount: "7"`.

Use the latest revision and send just the field the editor understands. Preserve unrelated data. To clear a value send the declared default. Omitting both names preserves the stored value. Each request and merged record still has an 8 KiB limit, so avoid submitting redundant copies of large fields.

- A new record may supply both keys if they agree.
- An existing client that copies the whole response can change one key and leave its counterpart unchanged. The server compares the pair with the submitted revision and stores the edit once under the original name.
- Invalid conversions and contradictory changes return HTTP 400. A stale revision returns HTTP 409. Reload and reconcile before retrying.
- Undeclared fields still follow replacement semantics. The separate state document API is unchanged.

## Activation and recovery

Upgrade the serving process and deployment tools before publishing version 2. Keep the upgraded host running through application rollback. Take a current [portable backup](SELF_HOSTED_APPS.md#storage-and-backup) before deploying.

Peyton checks all affected records, including archives, under the site writer lock before activation. SQLite iterates the inventory and PostgreSQL reads 64 slots at a time. If an undeclared destination already exists in any affected row or a value cannot round-trip, the host keeps the current release and its data. Choose a fresh destination or preserve the previous type. The check can delay saves on a large site.

The site commits the release pointer and field mappings together in its local control database. This changes neither the physical SQL columns nor product rows. The site keeps the mappings even after an application rollback to protect clients that still have the newer editor open. The conversion limits continue to apply. Site status reports the retained alias count under `recordFields.aliases`. Portable backups include the mappings. This mechanism provides no destructive column removal, arbitrary SQL execution or rollback of the hosting software.
