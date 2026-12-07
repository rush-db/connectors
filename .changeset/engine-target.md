---
'@rushdb/connectors': minor
---

rushdb-sync: an engine target (`rushdb: { target: engine, url, tenant, token }`) writes straight to a standalone RushDB engine over Protocol v1.

- Streams are ingested merged by `external_id`, so a re-run updates instead of duplicating.
- Nested objects become child records, with ids derived from the root's label, the root's id and the path. Relations become relationships.
- The field doctrine comes from each stream's `fields:` (`keep`, `hash` or `drop` by source path), on top of the default rules for fields nobody reviewed. The id follows it too.
- Ids outside the key encoding (ObjectId, string, int32/int64, UUID, or a document of these) are refused.
- `http://` reaches only loopback or the hosts listed in `allowInsecureHosts`.

The key encoding is pinned by golden vectors in `test/vectors/key-encoding.json`. Configs without a `target` keep working as before.

With the default target, `http://` to a host other than loopback still works, but it now prints a warning at startup.
