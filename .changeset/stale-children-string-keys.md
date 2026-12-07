---
'@rushdb/connectors': minor
---

rushdb-sync: nested records that a re-synced document no longer holds are removed, and string ids stay strings on both targets.

- Engine target: after a page of documents is ingested in full, the children of exactly those roots that the page no longer holds (past the end of a shrunk array, a nested object that went away, and their own children) are deleted with their relationships, among the labels the stream's nested records have; records of other labels stay. Nothing is deleted for a page whose ingest was retried or partial. A root id that begins like a child id of a configured label (`CLIENT/…/`) is now refused.
- Default target (RushDB): ids and relation-field references are sent as the source holds them, so a string that reads as a datetime without a zone (`2024-01-02 03:04:05`) is no longer rewritten to `2024-01-02T03:04:05Z`, matching the key encoding and its golden vectors (four more string vectors).

**Breaking:** on the default target, rows whose id or reference has that form are written under a new id, next to the record synced before. rushdb-sync logs this once per stream with both forms; docs/sync.md ("Ids that read as datetimes") has the cleanup steps. Streams without such ids are not affected.

docs/sync.md now explains how source field names become property names (snake_case ASCII: `clientId` → `client_id`), how relation fields and nested paths map, and where names collide. The golden vectors gain a `names` section that pins these conversions.
