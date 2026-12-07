---
'@rushdb/connectors': minor
---

rushdb-sync: an engine target (`rushdb: { target: engine, url, tenant, token }`) writes straight to a standalone RushDB engine over Protocol v1. Streams are ingested merged by `external_id`, so a re-run updates instead of duplicating. Nested objects become child records with ids derived from their root and path, and relations become relationships. The field doctrine comes from each stream's `fields:` (`keep`, `hash`, `drop` by source path), on top of the default rules for fields nobody reviewed. The key encoding of `external_id` is pinned by golden vectors in `test/vectors/key-encoding.json`. Configs without a `target` keep working as before.
