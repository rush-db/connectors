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

### Record ids

Every record carries an `external_id`, so a reader can join back to the source. The engine merges records by label and `external_id`, so a root id only has to be unique within its label:

- a root record: the source id. ObjectId → 24-character lowercase hex, string → itself, int32 / int64 → decimal, UUID → canonical hyphenated form. A compound `_id` (a document) → its fields in order as compact JSON with typed values: `{"id":{"$numberLong":"1"},"region":"eu"}`. Any other type (a double with a fraction, a date, a boolean, Decimal128, other binary data) is refused: the run stops with an error naming the field and the type. References in relation fields are encoded the same way;
- a child record: the root's label, the root's id and the path to the child, each part percent-encoded, array positions written `#<index>`, joined with `/`. `contact` of client `65f0…` is `CLIENT/65f0…/contact`, the second element of its `addresses` is `CLIENT/65f0…/addresses/#1`. A key that holds a dot (`{"a.b": …}`) and the nesting it spells (`{a: {b: …}}`) get different ids, and so do the children of two labels whose records share an id.

The id leaves the host as `external_id`, so it follows the doctrine: with `fields: { email: hash }` on a stream keyed by `email`, `external_id` is the keyed hash of the id, and children's ids are built from that hash. `drop` on the id is refused, and so is an id whose name looks like personal data without a rule. A relation field must be hashed exactly when its target's id is, so the link still joins; a relation field whose name looks like personal data needs a rule too, rather than being dropped and linking nothing.

Ids and references are hashed exactly as they are, so `aB3x` and `Ab3X` stay two records. Other hashed fields (`contact.email: hash`) are trimmed and lowercased first, so the same address hashes the same however it was typed.

The golden vectors in `test/vectors/key-encoding.json` pin this encoding; tools that join to these records can test against the same file.

Array children are identified by their position: when the order of an array changes, the children are rewritten in place (the record at `#0` takes the new first element). When an array shrinks, the children past its new end stay in the engine; removing them is not part of this target yet.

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
