---
'@rushdb/connectors': minor
---

rushdb-sync: name collisions are no longer silent, and a field can be renamed.

- When two source paths of a stream become one property (`accountID` and `account_id`, `contactCity` and `contact.city` on the default target), rushdb-sync logs it once per stream, naming both paths. It does the same for a key with no ASCII letter or digit, which becomes `value`. Property names don't change: a record still keeps one of the colliding values.
- `fields: { <path>: { as: <name> } }` gives a source path its own property name, on both targets. On the default target `fields:` takes only renames; on the engine target a rename combines with a rule (`{ as, rule }`).
- The id and relation fields can't be renamed. In a collision with a relation field, the relation field keeps the property, so links still join, and the warning names the other field to rename.
- `as` can't be a name rushdb-sync or RushDB writes itself (`external_id`, `synced_at`, `deleted`, `deleted_at`). Two renames to one name, or a rename that still collides with another path, are config errors that name both paths.
- Engine target: renaming a nested object moves its records to the new label. The stale-children cleanup compares label as well as id, so the old-label records are removed on the next run.
- Each stream's renames are logged at startup.
- Batches, `dry-run` and the field report all use the renamed names.
