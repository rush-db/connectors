# @rushdb/connectors

## 0.5.0

### Minor Changes

- 94c43bb: rushdb-sync: name collisions are no longer silent, and a field can be renamed.

  - When two source paths of a stream become one property (`accountID` and `account_id`, `contactCity` and `contact.city` on the default target), rushdb-sync logs it once per stream, naming both paths. It does the same for a key with no ASCII letter or digit, which becomes `value`. Property names don't change: a record still keeps one of the colliding values.
  - `fields: { <path>: { as: <name> } }` gives a source path its own property name, on both targets. On the default target `fields:` takes only renames; on the engine target a rename combines with a rule (`{ as, rule }`).
  - The id and relation fields can't be renamed. In a collision with a relation field, the relation field keeps the property, so links still join, and the warning names the other field to rename.
  - `as` can't be a name rushdb-sync or RushDB writes itself (`external_id`, `synced_at`, `deleted`, `deleted_at`). Two renames to one name, or a rename that still collides with another path, are config errors that name both paths.
  - Engine target: renaming a nested object moves its records to the new label. The stale-children cleanup compares label as well as id, so the old-label records are removed on the next run.
  - Each stream's renames are logged at startup.
  - Batches, `dry-run` and the field report all use the renamed names.

## 0.4.0

### Minor Changes

- bd81804: rushdb-sync: nested records that a re-synced document no longer holds are removed, and string ids stay strings on both targets.

  - Engine target: after a page of documents is ingested in full, the children of exactly those roots that the page no longer holds (past the end of a shrunk array, a nested object that went away, and their own children) are deleted with their relationships, among the labels the stream's nested records have; records of other labels stay. Nothing is deleted for a page whose ingest was retried or partial. A root id that begins like a child id of a configured label (`CLIENT/…/`) is now refused.
  - Default target (RushDB): ids and relation-field references are sent as the source holds them, so a string that reads as a datetime without a zone (`2024-01-02 03:04:05`) is no longer rewritten to `2024-01-02T03:04:05Z`, matching the key encoding and its golden vectors (four more string vectors).

  **Breaking:** on the default target, rows whose id or reference has that form are written under a new id, next to the record synced before. rushdb-sync logs this once per stream with both forms; docs/sync.md ("Ids that read as datetimes") has the cleanup steps. Streams without such ids are not affected.

  docs/sync.md now explains how source field names become property names (snake_case ASCII: `clientId` → `client_id`), how relation fields and nested paths map, and where names collide. The golden vectors gain a `names` section that pins these conversions.

## 0.3.0

### Minor Changes

- 40567d2: rushdb-sync: an engine target (`rushdb: { target: engine, url, tenant, token }`) writes straight to a standalone RushDB engine over Protocol v1.

  - Streams are ingested merged by `external_id`, so a re-run updates instead of duplicating.
  - Nested objects become child records, with ids derived from the root's label, the root's id and the path. Relations become relationships.
  - The field doctrine comes from each stream's `fields:` (`keep`, `hash` or `drop` by source path), on top of the default rules for fields nobody reviewed. The id follows it too.
  - Ids outside the key encoding (ObjectId, string, int32/int64, UUID, or a document of these) are refused.
  - `http://` reaches only loopback or the hosts listed in `allowInsecureHosts`.

  The key encoding is pinned by golden vectors in `test/vectors/key-encoding.json`. Configs without a `target` keep working as before.

  With the default target, `http://` to a host other than loopback still works, but it now prints a warning at startup.

### Patch Changes

- 13a4d99: rushdb-sync: MongoDB streams now read past their first page. A page position is stored as JSON, so an ObjectId, UUID, Long or Decimal128 `_id` and a date cursor were compared as strings in the next page's filter, and MongoDB never matches a string against those types. A collection with such ids and no cursor stopped after its first page, and a stream with a date cursor found no rows after its first checkpoint. Positions now record the type of each value (`idType`, `cursorType`) and the MongoDB driver restores it.

  A MongoDB checkpoint saved by an earlier release has no types: the stream is read from the start once (records are upserted by their ids, so nothing is duplicated), with a warning in the log, and continues from typed checkpoints after that.

- 85fe0ee: rushdb-sync: MongoDB streams page by a BSON Timestamp cursor and by a compound document `_id` (kept as canonical Extended JSON, so field order and the types inside survive). Before, such a stream was read from the start every cycle, with a warning that wrongly called its checkpoint old. An id or cursor of a type that still can't be paged by (binary data that is not a UUID, a regular expression, MinKey/MaxKey, code) now fails its stream with an error naming the field and type, before anything is sent.

## 0.2.0

### Minor Changes

- a2d541b: **BREAKING:** `rushdb-agent` is now `rushdb-sync`, the on-prem database sync. The command, the Docker image, the config file and its environment variable are renamed, and the old names no longer work:

  | Before                                                     | Now                                         |
  | ---------------------------------------------------------- | ------------------------------------------- |
  | `rushdb-agent` command (`dist/rushdb-agent.cjs`)           | `rushdb-sync` (`dist/rushdb-sync.cjs`)      |
  | `ghcr.io/rush-db/rushdb-agent`                             | `ghcr.io/rush-db/rushdb-sync`               |
  | `rushdb-agent.yaml`, `/etc/rushdb-agent.yaml` in the image | `rushdb-sync.yaml`, `/etc/rushdb-sync.yaml` |
  | `RUSHDB_AGENT_CONFIG`                                      | `RUSHDB_SYNC_CONFIG`                        |

  To upgrade:

  1. **Docker image:** replace `ghcr.io/rush-db/rushdb-agent` with `ghcr.io/rush-db/rushdb-sync` in `docker run` commands, compose files and manifests. The old image is no longer published and will be removed, so its tags will stop pulling.
  2. **Config file:** rename `rushdb-agent.yaml` to `rushdb-sync.yaml`. In Docker, mount it at `/etc/rushdb-sync.yaml` (`-v …/rushdb-sync.yaml:/etc/rushdb-sync.yaml:ro`); a mount at `/etc/rushdb-agent.yaml` is no longer read.
  3. **Environment:** rename `RUSHDB_AGENT_CONFIG` to `RUSHDB_SYNC_CONFIG`; the old variable is no longer read.
  4. **Command:** run `rushdb-sync` instead of `rushdb-agent` (scripts, systemd units, cron). Global installs: `npm install -g @rushdb/connectors@0.2.0` removes the old command.
  5. **Token variable (optional):** the samples now use `${RUSHDB_SYNC_TOKEN}`. It is only a name your config refers to, so a config that keeps `${RUSHDB_AGENT_TOKEN}` works unchanged.

  Unchanged: the package `@rushdb/connectors` and its `@rushdb/connectors/agent` subpath, the token (`rag_…`) and the wire protocol. Logs are now prefixed `[rushdb-sync]`, requests send `User-Agent: rushdb-sync/<version>`, and the reported version follows the package version. The guide moved to `docs/sync.md`.

## 0.1.1

### Patch Changes

- b1640ef: Write the `rushdb-agent` bin path the way npm stores it, so publishing no longer warns that it had to correct `package.json`.
