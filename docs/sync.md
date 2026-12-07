# rushdb-sync: on-prem databases

`rushdb-sync` syncs PostgreSQL, MySQL / MariaDB, MongoDB and ClickHouse into RushDB from **inside your network**. RushDB never connects to your databases and never sees their credentials: rushdb-sync reads with a read-only user and pushes mapped records out over HTTPS to one host, the RushDB API you configure (RushDB Cloud, or your own RushDB server on the same network).

## Security model

| Concern | How rushdb-sync handles it |
| --- | --- |
| Inbound access | None. No listening port; outbound HTTPS to one URL only. |
| Database credentials | Read from the environment on your host (`${PG_URL}`); never sent anywhere. |
| What is read | Only the sources and streams in your config, and only the `columns` you list (recommended). |
| What is sent | Records mapped locally, after the stream's **field doctrine**: excluded fields are dropped and hashed fields hashed on your host, before anything leaves. Fields nobody reviewed that look like personal data (email, phone, IDs, cards, IBAN, birth dates, addresses, IPs, credentials) are dropped by default. |
| Field review | `rushdb-sync fields` reports field names, types and PII findings so a person can set the doctrine in RushDB. It never sends values, not even masked. |
| Writes to your database | Impossible by construction: read-only sessions (`default_transaction_read_only`, `SET SESSION TRANSACTION READ ONLY`, ClickHouse `readonly=1`, MongoDB secondary reads) on top of a read-only user. |
| RushDB credential | One token per connection (`rag_…`), shown once, stored hashed. It can write that connection's batches and read its settings, nothing else; rotate it in RushDB at any time. |
| Proof of what left | `dry-run` prints the next records exactly as they would be sent. `auditLog: /var/log/rushdb-sync.jsonl` keeps a local log of every run and batch (counts only). |
| Supply chain | Apache-2.0 source in this repository; the container runs as a non-root user and works with a read-only filesystem. Pin the image by digest. |
| Corporate TLS | Set `NODE_EXTRA_CA_CERTS=/path/ca.pem` to trust your proxy or private CA. |

## Set up

1. In RushDB: **Data sources → Connect a source → On-prem databases**. Copy the token (shown once).
2. Create a read-only user for each database (below).
3. Write `rushdb-sync.yaml` (`rushdb-sync init` prints a sample) and keep secrets in the environment.
4. `rushdb-sync check` (connects to every source and to RushDB; changes nothing).
5. `rushdb-sync fields`, then review the fields of each stream in RushDB: keep, drop or hash each one. That becomes the stream's doctrine for every later batch; fields that appear later are held back until reviewed.
6. `rushdb-sync dry-run` to see exactly what would be sent.
7. `rushdb-sync run` (as a service). The interval is set in RushDB; **Sync now** there is picked up within `pollSeconds`.

```bash
docker run -d --name rushdb-sync --restart unless-stopped --read-only --cap-drop ALL \
  -e RUSHDB_SYNC_TOKEN -e CLICKHOUSE_URL \
  -v /etc/rushdb-sync.yaml:/etc/rushdb-sync.yaml:ro \
  ghcr.io/rush-db/rushdb-sync:0.2.0 run
```

Without Docker: `npm install -g @rushdb/connectors` plus the driver you need (`pg`, `mysql2`, `mongodb` or `@clickhouse/client`), then `rushdb-sync run --config rushdb-sync.yaml`.

## Configuration

```yaml
rushdb:
  url: https://api.rushdb.com          # or your RushDB server
  token: ${RUSHDB_SYNC_TOKEN}
  # allowInsecure: true                 # only for http:// to a RushDB on your private network
pollSeconds: 30
auditLog: /var/log/rushdb-sync.jsonl   # optional, counts only

sources:
  - name: warehouse                     # stream ids are <source>.<stream>
    type: clickhouse                    # postgres | mysql | mongodb | clickhouse
    url: ${CLICKHOUSE_URL}
    database: analytics
    streams:
      - name: accounts
        label: ACCOUNT                  # the label in RushDB
        table: accounts                 # or query: SELECT … (wrapped as a subquery) / collection: (MongoDB)
        id: account_id                  # unique and stable
        cursor: updated_at              # grows when a row changes; omit to re-read everything each cycle
        columns: [account_id, name, plan, region, updated_at]   # only these leave the host
        deleted: { column: is_deleted, value: 1 }               # soft-delete flag → deletion in RushDB
        batchSize: 1000
      - name: invoices
        label: INVOICE
        query: SELECT invoice_id, account_id, amount, status, updated_at FROM invoices FINAL
        id: invoice_id
        cursor: updated_at
        relations:
          - { type: BILLED_TO, target: warehouse.accounts, field: account_id }
```

### How rows are read

Each page is a keyset query: rows after the last `(cursor, id)` seen, ordered by them, so a page never skips or repeats a row even when many share a cursor value, and an interrupted run resumes at its checkpoint (RushDB stores it only after the batch is written). Records get stable ids from (connection, stream, id), so re-reads update instead of duplicating.

- **ClickHouse** has no change log a CDC tool can follow: use an `updated_at` or the version column of a `ReplacingMergeTree` as the cursor, and `FINAL` in a `query` when you need merged rows.
- **PostgreSQL / MySQL / MongoDB**: rushdb-sync is the simple, outbound-only path. For sub-second change capture use `debezium-server-rushdb` (logical replication, binlog, change streams) instead.
- Index the cursor and id columns (`(updated_at, id)`) on large tables.
- Hard deletes are not visible to a polling reader: use a soft-delete column, or re-read without a cursor.

### Ids that read as datetimes

An id, and a reference in a relation field, is sent as the source holds it: a string stays that string (the [key encoding](#record-ids) both targets follow). Other values that look like a datetime without a zone (`2024-01-02 03:04:05`, the text form ClickHouse and MySQL use) are still sent as UTC (`2024-01-02T03:04:05Z`).

Before rushdb-sync 0.4, ids and references in that form were rewritten the same way. Records synced before keep the old id, so after the upgrade a row whose id has that form is written as a new record next to the old one, and its links go to the new one. rushdb-sync logs this once per stream, with both forms of the first id it meets. To clean up a stream that logs it:

1. Run a full sync of the stream from RushDB, so every row is written under its new id.
2. Delete that label's records whose `external_id` has the old form (`YYYY-MM-DDTHH:MM:SSZ`, or with a fraction) and whose `synced_at` is before that run started. Their relationships go with them.

Streams whose ids and references never have that form are not affected.

## Engine target: a standalone RushDB engine

By default rushdb-sync reports to RushDB, which holds each connection's settings, field review and checkpoints. With `target: engine` it writes straight to a RushDB engine over Protocol v1 instead, with nothing in between: useful when you run the engine on its own (`rushdb/rushdb` image) on your network.

```yaml
rushdb:
  target: engine
  url: http://rushdb.internal:3000      # POST /protocol/v1/execute
  tenant: crm-data                      # multitenant engines; omit for a single-tenant one
  token: ${RUSHDB_ENGINE_TOKEN}         # a capability token with write on the tenant
  hashKey: ${RUSHDB_SYNC_HASH_KEY}      # for fields: hash (at least 16 characters)
  intervalMinutes: 60                   # between cycles of run
  allowInsecure: true                   # http:// to loopback (localhost, 127.0.0.1, ::1) …
  allowInsecureHosts: [rushdb]          # … or to these hosts (compose service names); anything else needs https://

sources:
  - name: wealth
    type: mongodb
    url: ${MONGO_URL}
    streams:
      - name: clients
        label: CLIENT
        collection: clients
        fields:                         # the field doctrine, by source path
          name: keep
          contact.email: hash
          kyc: drop                     # drops the whole kyc object
          accountID: { as: account_ref }  # a name of its own (see Property names)
      - name: accounts
        label: ACCOUNT
        collection: accounts
        relations:
          - { type: HOLDS, target: wealth.clients, field: clientId, direction: in }
```

What changes against the default target:

| | Default target (RushDB) | Engine target |
| --- | --- | --- |
| Field doctrine | Reviewed in RushDB after `rushdb-sync fields` | Each stream's `fields:` in the config. A path without a rule passes unless its name looks like personal data (the same rules as unreviewed fields); `keep` lets a field through even when its name looks personal. `hash` rules need `hashKey`. The id follows the doctrine too (below). |
| Nested objects | Flattened into `parent_child` properties | Child records: a nested object, and each object of an array, becomes a record labelled with its key in UPPER_SNAKE_CASE (`contact` → `CONTACT`), linked from its parent with the engine's default relationship type. Arrays of plain values stay properties. |
| Writes | Batches to the connection | `ingest` requests with `mergeBy: [external_id]` and `mergeStrategy: rewrite`: a record holds exactly what the source holds now, and a re-run updates instead of duplicating. At most 500 documents and about 4 MiB per request. |
| Relations | Linked by RushDB | After every stream is written, one `linkRecords` per relation joins the reference field to the target's `external_id`. Existing edges are skipped. A field holding an array of references links to each of them. |
| Checkpoints | Kept in RushDB | None: every cycle reads each stream in full. |
| `deleted:` | Soft deletes become deletions | Not supported; the config is refused. |
| Commands | all | `check`, `dry-run`, `once`, `run`. `fields` isn't used: check the doctrine's effect with `dry-run`. |

A failed request stops the run with the engine's error (`write_conflict` and other retryable errors are retried first).

### Property names

Source field names are not kept as they are: each becomes a snake_case ASCII property name, the convention every connector uses. Query RushDB with these names, not the source's:

- camelCase splits at each lowercase letter or digit followed by a capital: `clientId` → `client_id`, `createdAt` → `created_at`, `accountNumber` → `account_number`, `accountID` → `account_id`, `userIDs` → `user_ids`, `address2Line` → `address2_line`. A run of capitals is not split: `HTTPServer` → `httpserver`, `IBAN` → `iban`.
- Every other run of characters outside `A-Z`, `a-z` and `0-9` becomes one `_`, and leading or trailing `_` go: `Close Date` → `close_date`, `kebab-case` → `kebab_case`, `a.b` → `a_b`, `__v` → `v`. Non-ASCII letters count as such characters: `größe` → `gr_e`, and a name with no ASCII letter or digit becomes `value`.
- A name that starts with a digit gets `f_` in front: `2fa` → `f_2fa`.
- Names that become the same property collide: a record keeps only one of the values (`accountID` and `account_id`, `a.b` and `a_b`). rushdb-sync logs each collision once per stream, naming both source paths, and a key with no ASCII letter or digit too (it becomes `value`, as every such key does). Nested objects under keys that convert to one label (`contact` and `Contact`) are not merged: both stay separate child records of that label (`CONTACT`), with ids built from the source names (`CLIENT/…/contact`, `CLIENT/…/Contact`).

### Renaming a field

Give a source path a name of its own with `fields: { <path>: { as: <name> } }`, on either target. On the default target (RushDB), `fields:` takes only renames; `keep`, `hash` and `drop` are reviewed in RushDB. On the engine target a rename combines with a rule: `{ as: email_work, rule: hash }`.

```yaml
fields:
  accountID: { as: account_ref }        # accountID and account_id both stay
  contact.zipCode: { as: zip_legacy }    # a key of a nested object
  名前: { as: full_name }
```

- `as` is a property name as RushDB keeps it (snake_case ASCII, not starting with a digit) and names the key at its own level. On the engine target that is the property of the record holding the key, or the label (upper-cased) of the child record an object becomes. On the default target, nested objects flatten into their parent, so `contact.zipCode: { as: zip_legacy }` gives `contact_zip_legacy`.
- Names that aren't renamed stay as they were: a rename changes only the property it names.
- The id and relation fields keep their names: `external_id` and links are built from them. In a collision with one of them, the relation field keeps the property and the warning names the other field to rename.
- On the default target the field review in RushDB sees the new name, so a rename away from a personal-looking name (`customerEmail: { as: contact_ref }`) loses the name-based PII signal; detection by value still applies. Rename personal fields to names that still say what they hold.
- `as` can't be a name rushdb-sync or RushDB writes itself: `external_id`, `synced_at`, `deleted`, `deleted_at`.
- Renaming a nested object on the engine target changes its records' label but not their ids (ids use source names). On the next run the records under the old label are deleted, like other stale children, and the new label holds them.
- Two renames to one name in the same place are a config error. So is a rename that still collides with another source path's property: the run stops and names both paths.
- At startup, rushdb-sync logs each stream's renames (`crm.clients: renames accountID → account_ref`), so a renamed property can always be traced to its source field.

A relation field stays a property too, under its converted name, holding the reference as the key encoding writes it: `clientId` → `client_id: "65f0…"`. The relationship is linked from it.

A nested object becomes a child record whose label is its key, converted and upper-cased, and whose properties are converted the same way: `{ portfolioSettings: { rebalanceDay: 3, targetMix: { equityPct: 60 } } }` gives a `PORTFOLIO_SETTINGS` record with `rebalance_day: 3`, linked to a `TARGET_MIX` record with `equity_pct: 60`. Each element of an array of objects becomes a child record of that label. Field rules (`fields:`) and child ids use the source names (`contact.email`, `CLIENT/…/contact`), not the converted ones.

The `names` section of `test/vectors/key-encoding.json` pins these conversions.

### Record ids

Every record carries an `external_id`, so a reader can join back to the source. The engine merges records by label and `external_id`, so a root id only has to be unique within its label:

- a root record: the source id. ObjectId → 24-character lowercase hex, string → itself, int32 / int64 → decimal, UUID → canonical hyphenated form. A compound `_id` (a document) → its fields in order as compact JSON with typed values: `{"id":{"$numberLong":"1"},"region":"eu"}`. Any other type (a double with a fraction, a date, a boolean, Decimal128, other binary data) is refused: the run stops with an error naming the field and the type. References in relation fields are encoded the same way;
- a child record: the root's label, the root's id and the path to the child, each part percent-encoded, array positions written `#<index>`, joined with `/`. `contact` of client `65f0…` is `CLIENT/65f0…/contact`, the second element of its `addresses` is `CLIENT/65f0…/addresses/#1`. A key that holds a dot (`{"a.b": …}`) and the nesting it spells (`{a: {b: …}}`) get different ids, and so do the children of two labels whose records share an id.

The id leaves the host as `external_id`, so it follows the doctrine: with `fields: { email: hash }` on a stream keyed by `email`, `external_id` is the keyed hash of the id, and children's ids are built from that hash. `drop` on the id is refused, and so is an id whose name looks like personal data without a rule. A relation field must be hashed exactly when its target's id is, so the link still joins; a relation field whose name looks like personal data needs a rule too, rather than being dropped and linking nothing.

Ids and references are hashed exactly as they are, so `aB3x` and `Ab3X` stay two records. Other hashed fields (`contact.email: hash`) are trimmed and lowercased first, so the same address hashes the same however it was typed.

The golden vectors in `test/vectors/key-encoding.json` pin this encoding; tools that join to these records can test against the same file.

Array children are identified by their position: when the order of an array changes, the children are rewritten in place (the record at `#0` takes the new first element).

Children a document no longer holds are removed: after a page of documents is ingested, the records whose ids start with one of those roots' child prefix (`CLIENT/65f0…/`) and are not in the page are deleted, with their relationships and their own children. That covers an array that shrank and a nested object that went away. Only children of the roots in that page are touched, and only records of the labels the stream's nested records have (the labels nested ingest put below the stream's label, from the engine's schema): a record of any other label stays, whatever its id. Nothing is deleted for a page whose ingest needed a retried request or did not write every record: those children go on a later run. A row without an id is skipped with a warning and does not hold back the rest of its page. A root id that begins like a child id (`CLIENT/…/` for a stream labelled `CLIENT`) is refused, so the cleanup can never take a root for a child. A root that disappears from the source keeps its record and children: the engine target does not remove roots.

The engine types string values that read as dates, times or datetimes (`2024-05-01`, `10:30`, `…T10:30:00Z`), `external_id` included, and treats ids that name the same instant or time as one: `2024-05-01T00:00:00Z` and `2024-05-01T00:00:00.000Z`, or `10:30` and `10:30:00`, become one record, and such an id reads back in the engine's form (`10:30:00`). rushdb-sync sends these ids as they are; until the engine keeps `external_id` as text, string ids of that kind that differ only in how they write the same value are merged.

On large labels, declare an ordered index on `external_id` (the engine's `index.create`): the merge looks records up by it.

## Read-only users

PostgreSQL:
```sql
CREATE ROLE rushdb_reader LOGIN PASSWORD '…';
GRANT CONNECT ON DATABASE app TO rushdb_reader;
GRANT USAGE ON SCHEMA public TO rushdb_reader;
GRANT SELECT ON public.accounts, public.invoices TO rushdb_reader;   -- only what you sync
ALTER ROLE rushdb_reader SET default_transaction_read_only = on;
```

MySQL / MariaDB:
```sql
CREATE USER 'rushdb_reader'@'10.%' IDENTIFIED BY '…';
GRANT SELECT ON app.accounts TO 'rushdb_reader'@'10.%';
GRANT SELECT ON app.invoices TO 'rushdb_reader'@'10.%';
```

ClickHouse:
```sql
CREATE USER rushdb_reader IDENTIFIED WITH sha256_password BY '…' SETTINGS readonly = 1;
GRANT SELECT ON analytics.accounts TO rushdb_reader;
GRANT SELECT ON analytics.invoices TO rushdb_reader;
```

MongoDB:
```js
db.getSiblingDB('admin').createUser({
  user: 'rushdb_reader', pwd: '…',
  roles: [{ role: 'read', db: 'app' }]
})
```

## Commands

| Command | What it does |
| --- | --- |
| `init` | Print a sample configuration. |
| `check` | Connect to every source and to RushDB; change nothing. |
| `fields` | Profile fields locally and report names, types and PII findings to RushDB (no values). |
| `dry-run` | Print the next records of each stream as they would be sent, after the doctrine. Sends nothing. |
| `once [--full]` | One sync cycle, then exit (cron-friendly). `--full` ignores checkpoints. |
| `run` | Keep syncing. |

## Protocol

Some internal names keep the old `agent` wording, because deployed binaries and stored data use them: the API route `/api/v1/agent`, the token header `x-rushdb-agent-token`, the token prefix `rag_`, the connector id `agent` (`db.connections.create({ connectorId: 'agent' })`) and the library subpath `@rushdb/connectors/agent`. They are not renamed.

## Renamed from rushdb-agent

`rushdb-agent` was renamed to `rushdb-sync` in 0.2.0, and the old names no longer work. To upgrade:

1. **Docker image:** replace `ghcr.io/rush-db/rushdb-agent` with `ghcr.io/rush-db/rushdb-sync` in `docker run` commands, compose files and manifests. The old image is no longer published and will be removed, so its tags will stop pulling.
2. **Config file:** rename `rushdb-agent.yaml` to `rushdb-sync.yaml`. In Docker, mount it at `/etc/rushdb-sync.yaml` (`-v …/rushdb-sync.yaml:/etc/rushdb-sync.yaml:ro`); a mount at `/etc/rushdb-agent.yaml` is no longer read.
3. **Environment:** rename `RUSHDB_AGENT_CONFIG` to `RUSHDB_SYNC_CONFIG`; the old variable is no longer read.
4. **Command:** run `rushdb-sync` instead of `rushdb-agent` (scripts, systemd units, cron). Global installs: `npm install -g @rushdb/connectors@0.2.0` removes the old command.
5. **Token variable (optional):** the samples now use `${RUSHDB_SYNC_TOKEN}`. It is only a name your config refers to, so a config that keeps `${RUSHDB_AGENT_TOKEN}` works unchanged.
