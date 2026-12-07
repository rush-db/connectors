import { readFileSync } from 'node:fs'

import { parse as parseYaml } from 'yaml'
import { z } from 'zod'

import { autoExcludes } from '../pii'
import { propertyName } from '../runtime/mapper'

/*
 * The agent's local configuration. It lives on the customer's host and is
 * the outer wall of what can leave their network: only the sources and
 * streams listed here are read, only the `columns` listed (when given) are
 * selected, and the field doctrine set in RushDB is applied on top before
 * a batch is sent. Secrets come from the environment (`${VAR}`), never from
 * RushDB.
 */

const relationSchema = z.object({
  type: z.string().regex(/^[A-Z][A-Z0-9_]*$/),
  /** Another stream of this config, as `<source>.<stream>`. */
  target: z.string(),
  /** The column holding the target's id. */
  field: z.string(),
  direction: z.enum(['in', 'out']).optional()
})

const fieldRuleSchema = z.enum(['keep', 'hash', 'drop'])

/**
 * `fields:` entries are a rule (`keep`, `hash`, `drop`) or `{ as, rule? }`:
 * `as` renames the key at its source path. The stream keeps the two apart:
 * `fields` holds the rules, `renames` the new names, both by source path.
 */
const splitFieldEntries = (stream: unknown) => {
  if (!stream || typeof stream !== 'object' || !('fields' in stream) || !stream.fields || typeof stream.fields !== 'object') {
    return stream
  }
  const fields: Record<string, unknown> = {}
  const renames: Record<string, unknown> = {}
  for (const [path, entry] of Object.entries(stream.fields as Record<string, unknown>)) {
    if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
      const { as, rule, ...rest } = entry as Record<string, unknown>
      if (Object.keys(rest).length) {
        // Left for the schema to refuse by name.
        fields[path] = entry
        continue
      }
      renames[path] = as
      if (rule !== undefined) {
        fields[path] = rule
      }
    } else {
      fields[path] = entry
    }
  }
  return { ...stream, fields: Object.keys(fields).length ? fields : undefined, renames: Object.keys(renames).length ? renames : undefined }
}

export const agentStreamSchema = z.preprocess(
  splitFieldEntries,
  z
  .object({
    name: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
    label: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/),
    /** SQL sources: a table (`schema.table`) or a SELECT. MongoDB: a collection. */
    table: z.string().optional(),
    query: z.string().optional(),
    collection: z.string().optional(),
    /** MongoDB only: a filter document applied to every read. */
    filter: z.record(z.unknown()).optional(),
    /** The column identifying a row (unique, never changes). */
    id: z.string().default('id'),
    /** A column that grows when a row changes (`updated_at`, a version). Without one, every cycle reads everything. */
    cursor: z.string().optional(),
    /** Only these columns leave the host (besides id and cursor). Recommended. */
    columns: z.array(z.string()).optional(),
    relations: z.array(relationSchema).optional(),
    /** A row is a deletion when this column has this value (soft-delete flags). */
    deleted: z.object({ column: z.string(), value: z.unknown().default(true) }).optional(),
    /**
     * Engine target: the field doctrine, by source path (`kyc.ssn`, `contact.email`).
     * Unlisted fields pass unless their name looks like personal data. Renames
     * (`{ as }`) are split out into `renames`; they are the only entries the
     * default target takes.
     */
    fields: z.record(fieldRuleSchema).optional(),
    /**
     * Property names by source path, from `fields: { path: { as: name } }`:
     * the key at that path is read as `name`, for names that would collide
     * (`accountID` and `account_id`) or that hold no ASCII letter or digit.
     */
    renames: z
      .record(
        z
          .string()
          .refine((name) => name !== '' && propertyName(name) === name, {
            message: 'as must be a property name as RushDB keeps them: snake_case ASCII, not starting with a digit'
          })
      )
      .optional(),
    batchSize: z.number().int().min(1).max(5000).default(1000)
  })
  .refine((stream) => [stream.table, stream.query, stream.collection].filter(Boolean).length === 1, {
    message: 'A stream has exactly one of table, query or collection'
  })
)
export type AgentStreamConfig = z.output<typeof agentStreamSchema>

export const agentSourceSchema = z.object({
  name: z.string().regex(/^[A-Za-z0-9_-]{1,100}$/),
  type: z.enum(['postgres', 'mysql', 'mongodb', 'clickhouse']),
  /** Connection URL. Use a read-only user. */
  url: z.string().min(1),
  /** MongoDB: the database (when the URL has none). ClickHouse: the database. */
  database: z.string().optional(),
  streams: z.array(agentStreamSchema).min(1)
})
export type AgentSourceConfig = z.output<typeof agentSourceSchema>

const platformTargetSchema = z.object({
  target: z.literal('platform'),
  /** The RushDB API: RushDB Cloud or your own server. */
  url: z.string().url(),
  /** The connection's agent token (`rag_…`), shown once in RushDB. */
  token: z.string().min(20),
  /** Allow http:// (a self-hosted RushDB on the same private network). */
  allowInsecure: z.boolean().default(false)
})

/**
 * A standalone RushDB engine, written to over Protocol v1 with no platform
 * in between: the field doctrine comes from each stream's `fields`, and
 * every cycle reads its streams in full (there is nowhere to keep checkpoints).
 */
const engineTargetSchema = z.object({
  target: z.literal('engine'),
  /** The engine's HTTP address (`POST /protocol/v1/execute`). */
  url: z.string().url(),
  /** The tenant scope on a multitenant engine; omit for a single-tenant one. */
  tenant: z.string().min(1).max(1024).optional(),
  /** A capability token with `write` on the tenant (or the engine's bootstrap token). */
  token: z.string().min(1),
  /** Key for `hash` fields: the same key and value always give the same hash. Without one, `hash` fields are dropped. */
  hashKey: z.string().min(16).optional(),
  /** Minutes between cycles of `run`. */
  intervalMinutes: z.number().int().min(1).max(10_080).default(60),
  /** Allow http:// to a loopback address (localhost, 127.0.0.1, ::1) or to a host in `allowInsecureHosts`. */
  allowInsecure: z.boolean().default(false),
  /** Hosts besides loopback that http:// may reach with `allowInsecure` (compose service names). */
  allowInsecureHosts: z.array(z.string().min(1)).default([])
})

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

export const agentConfigSchema = z.object({
  rushdb: z.preprocess(
    // Without a target: RushDB (the platform), as before the engine target existed.
    (value) => (value && typeof value === 'object' && !('target' in value) ? { ...value, target: 'platform' } : value),
    z.discriminatedUnion('target', [platformTargetSchema, engineTargetSchema])
  ),
  sources: z.array(agentSourceSchema).min(1),
  /** Seconds between checks for "Sync now" between cycles. */
  pollSeconds: z.number().int().min(5).max(3600).default(30),
  /** Where the agent writes its local log of what it sent (counts only, no values). Off when unset. */
  auditLog: z.string().optional()
})
export type AgentConfig = z.output<typeof agentConfigSchema>
export type EngineTargetConfig = z.output<typeof engineTargetSchema>

/** `${VAR}` and `${VAR:-default}` from the environment; a missing variable without a default is an error. */
export function interpolateEnv(text: string, env: NodeJS.ProcessEnv = process.env): string {
  return text.replace(/\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/gi, (_match, name: string, fallback?: string) => {
    const value = env[name] ?? fallback
    if (value === undefined) {
      throw new Error(`Environment variable ${name} is not set (used in the rushdb-sync config)`)
    }
    return value
  })
}

export function parseAgentConfig(text: string, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  const raw = parseYaml(interpolateEnv(text, env))
  const config = agentConfigSchema.parse(raw)
  if (!config.rushdb.allowInsecure && !config.rushdb.url.startsWith('https://')) {
    throw new Error('rushdb.url must be https:// (set rushdb.allowInsecure for a RushDB on your own private network)')
  }
  if (config.rushdb.target === 'engine' && !config.rushdb.url.startsWith('https://')) {
    const host = new URL(config.rushdb.url).hostname
    if (!LOOPBACK.has(host) && !config.rushdb.allowInsecureHosts.includes(host)) {
      throw new Error(`rushdb.url: http:// reaches only loopback or a host listed in rushdb.allowInsecureHosts; ${host} needs https://`)
    }
  }
  const names = new Set<string>()
  for (const source of config.sources) {
    for (const stream of source.streams) {
      const id = streamId(source, stream)
      if (names.has(id)) {
        throw new Error(`Duplicate stream ${id}`)
      }
      names.add(id)
      if (source.type === 'mongodb' ? !stream.collection : stream.collection) {
        throw new Error(`${id}: MongoDB streams use collection; SQL streams use table or query`)
      }
      if (config.rushdb.target === 'engine' && stream.deleted) {
        throw new Error(`${id}: deleted is not supported with the engine target`)
      }
      if (config.rushdb.target === 'platform' && stream.fields) {
        throw new Error(`${id}: fields is for the engine target; with RushDB the field doctrine is reviewed there`)
      }
      checkRenames(id, source, stream)
    }
  }
  for (const source of config.sources) {
    for (const stream of source.streams) {
      for (const relation of stream.relations ?? []) {
        if (!names.has(relation.target)) {
          throw new Error(`${streamId(source, stream)}: relation target ${relation.target} is not a stream of this config`)
        }
      }
    }
  }
  if (config.rushdb.target === 'engine') {
    checkEngineDoctrine(config.sources, Boolean(config.rushdb.hashKey))
  }
  return config
}

/** A warning for RushDB (the platform target) reached over http:// beyond loopback; undefined when there is nothing to warn about. */
export function insecureUrlWarning(config: AgentConfig): string | undefined {
  if (config.rushdb.target !== 'platform' || config.rushdb.url.startsWith('https://')) {
    return undefined
  }
  const host = new URL(config.rushdb.url).hostname
  return LOOPBACK.has(host) ? undefined : `rushdb.url uses http:// to ${host}: the token and every batch cross the network unencrypted; use https:// unless that network is trusted`
}

/** The column holding a stream's id (`_id` for MongoDB streams that keep the default). */
export const idColumnOf = (source: { type: string }, stream: { id: string }) => (source.type === 'mongodb' && stream.id === 'id' ? '_id' : stream.id)

/** Properties written by rushdb-sync and RushDB, on roots and children: the id, the sync time, soft deletions. */
const RESERVED_NAMES = new Set(['external_id', 'synced_at', 'deleted', 'deleted_at'])

/** Renames: never the id or a relation field (what links and external_id are built from), never two paths to one name. */
function checkRenames(id: string, source: AgentSourceConfig, stream: AgentStreamConfig) {
  const renames = stream.renames ?? {}
  const keyFields = new Set([idColumnOf(source, stream), ...(stream.relations ?? []).map((relation) => relation.field)])
  const byName = new Map<string, string>()
  for (const [path, name] of Object.entries(renames)) {
    if (RESERVED_NAMES.has(name)) {
      throw new Error(`${id}: fields renames ${path} to ${name}, which rushdb-sync and RushDB write themselves; choose another name`)
    }
    if (keyFields.has(path)) {
      throw new Error(`${id}: ${path} is the id or a relation field and keeps its name; rename the other field it collides with`)
    }
    const parent = path.includes('.') ? path.slice(0, path.lastIndexOf('.')) : ''
    const other = byName.get(`${parent}\u0000${name}`)
    if (other) {
      throw new Error(`${id}: fields renames both ${other} and ${path} to ${name}; give them different names`)
    }
    byName.set(`${parent}\u0000${name}`, path)
  }
}

/** Engine target: the id leaves as external_id, so it must follow the doctrine like every other field. */
function checkEngineDoctrine(sources: AgentSourceConfig[], hasHashKey: boolean) {
  const streams = new Map(sources.flatMap((source) => source.streams.map((stream) => [streamId(source, stream), { source, stream }])))
  for (const { source, stream } of streams.values()) {
    const id = streamId(source, stream)
    const rules = stream.fields ?? {}
    const idColumn = idColumnOf(source, stream)
    if (!hasHashKey && Object.values(rules).includes('hash')) {
      throw new Error(`${id}: fields has hash rules, but rushdb.hashKey is not set`)
    }
    if (rules[idColumn] === 'drop') {
      throw new Error(`${id}: the id ${idColumn} is sent as external_id and cannot be dropped; hash it, or keep it`)
    }
    if (!rules[idColumn] && autoExcludes(idColumn)) {
      throw new Error(`${id}: the id ${idColumn} looks like personal data and is sent as external_id; set fields: { ${idColumn}: hash } (or keep)`)
    }
    for (const relation of stream.relations ?? []) {
      if (!rules[relation.field] && autoExcludes(relation.field)) {
        throw new Error(
          `${id}: relation field ${relation.field} looks like personal data and would be dropped, so the link would match nothing; set fields: { ${relation.field}: hash } (or keep)`
        )
      }
      const target = streams.get(relation.target)!
      const targetHashed = (target.stream.fields ?? {})[idColumnOf(target.source, target.stream)] === 'hash'
      if (targetHashed !== (rules[relation.field] === 'hash')) {
        throw new Error(
          `${id}: relation field ${relation.field} must be hashed exactly when the id of ${relation.target} is, or the link matches nothing`
        )
      }
    }
  }
}

export function loadAgentConfig(path: string, env: NodeJS.ProcessEnv = process.env): AgentConfig {
  return parseAgentConfig(readFileSync(path, 'utf8'), env)
}

/** Which config file to load: `--config`, then `RUSHDB_SYNC_CONFIG`, then `rushdb-sync.yaml`. */
export function resolveConfigPath(argv: string[], env: NodeJS.ProcessEnv = process.env): string {
  const index = argv.indexOf('--config')
  return (index >= 0 ? argv[index + 1] : undefined) || env.RUSHDB_SYNC_CONFIG || 'rushdb-sync.yaml'
}

/** The stream's id in RushDB: `<source>.<stream>`. */
export const streamId = (source: { name: string }, stream: { name: string }) => `${source.name}.${stream.name}`

export const SAMPLE_CONFIG = `# rushdb-sync configuration. Secrets come from the environment.
rushdb:
  url: https://api.rushdb.com
  token: \${RUSHDB_SYNC_TOKEN}

sources:
  - name: warehouse
    type: clickhouse            # postgres | mysql | mongodb | clickhouse
    url: \${CLICKHOUSE_URL}     # a read-only user, e.g. https://reader:secret@clickhouse.internal:8443
    database: analytics
    streams:
      - name: accounts
        label: ACCOUNT
        table: accounts
        id: account_id
        cursor: updated_at      # rows are re-read when this grows
        columns: [account_id, name, plan, region, updated_at]   # only these leave the host
      - name: invoices
        label: INVOICE
        query: SELECT invoice_id, account_id, amount, status, updated_at FROM invoices WHERE status != 'draft'
        id: invoice_id
        cursor: updated_at
        relations:
          - { type: BILLED_TO, target: warehouse.accounts, field: account_id }
`
