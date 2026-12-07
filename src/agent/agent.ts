import { appendFileSync } from 'node:fs'
import { hostname } from 'node:os'

import { mapRecord, propertyName, type NamingOptions } from '../runtime/mapper'
import { applyFieldPolicy, profileFields, type FieldPolicy } from '../pii'
import { streamSpecSchema } from '../spec'
import { AgentApiError, type AgentClient, type AgentDescription, type RemoteStream } from './client'
import { streamId, type AgentConfig, type AgentSourceConfig, type AgentStreamConfig } from './config'
import { createDriver, isUntypedPosition, positionType, type Position, type Row, type SourceDriver } from './drivers'
import { engineDocument, idColumnOf } from './engine-document'
import { EngineApiError, type EngineClient } from './engine-client'
import { childKey } from './key-encoding'
import { normalizeValue } from './normalize'
import { childLabelsBelow, recordCountOf, removeStaleChildren } from './stale-children'

import { AGENT_VERSION } from './version'

import type { MappedRecord } from '../types'

export { AGENT_VERSION, normalizeValue }

/** A cursor value as a position keeps it: dates as ISO, big integers and BSON values (ObjectId, Long, Decimal128) as their string form. */
const cursorValue = (value: unknown) =>
  value instanceof Date ? value.toISOString()
  : typeof value === 'bigint' || (value !== null && typeof value === 'object') ? String(value)
  : value

function unsupportedPositionValue(stream: string, role: 'id' | 'cursor', field: string, value: unknown, type: unknown) {
  if (value !== null && value !== undefined && !type) {
    const kind = typeof value === 'object' ? ((value as object).constructor?.name ?? 'object') : typeof value
    throw new Error(
      `${stream}: the ${role} ${field} holds a ${kind === 'Object' ? 'document' : kind} value, which rushdb-sync cannot page by. ` +
        'Use an id or cursor of type ObjectId, UUID, string, number, Long, Decimal128, date, Timestamp or a document.'
    )
  }
}

/** Ingest requests the engine loads well: at most 500 documents and about 4 MiB each (one larger document goes alone). */
export function* ingestChunks<T>(documents: T[], maxDocuments = 500, maxBytes = 4 * 1024 * 1024): Generator<T[]> {
  let chunk: T[] = []
  let bytes = 0
  for (const document of documents) {
    const size = Buffer.byteLength(JSON.stringify(document))
    if (chunk.length && (chunk.length >= maxDocuments || bytes + size > maxBytes)) {
      yield chunk
      chunk = []
      bytes = 0
    }
    chunk.push(document)
    bytes += size
  }
  if (chunk.length) {
    yield chunk
  }
}

/** The position after a page: its last row's cursor and id, with their types; refuses a MongoDB value it cannot type. */
function positionAfter(source: AgentSourceConfig, stream: AgentStreamConfig, driver: SourceDriver, last: Row): Position {
  const idColumn = idColumnOf(source, stream)
  const lastId = last[idColumn]
  // A value JSON keeps the type of, or one the driver encodes itself (MongoDB Timestamp, document ids).
  const typed = (value: unknown, stored: unknown) => {
    const type = positionType(value)
    return type || value === null || value === undefined ? { value: stored, type } : (driver.encodePosition?.(value) ?? { value: stored, type })
  }
  const idPart = typed(lastId, normalizeValue(lastId))
  const cursorPart = stream.cursor ? typed(last[stream.cursor], cursorValue(last[stream.cursor])) : undefined
  if (source.type === 'mongodb') {
    // A value a position cannot type would match nothing: refuse it before anything is sent.
    unsupportedPositionValue(streamId(source, stream), 'id', idColumn, lastId, idPart.type)
    if (stream.cursor) {
      unsupportedPositionValue(streamId(source, stream), 'cursor', stream.cursor, last[stream.cursor], cursorPart?.type)
    }
  }
  return {
    id: idPart.value,
    ...(idPart.type ? { idType: idPart.type } : {}),
    ...(cursorPart ? { cursor: cursorPart.value } : {}),
    ...(cursorPart?.type ? { cursorType: cursorPart.type } : {})
  }
}

/** The record mapping of a configured stream, as a connector stream spec (same mapper as SaaS connectors). */
export function streamSpecOf(source: AgentSourceConfig, stream: AgentStreamConfig) {
  const id = source.type === 'mongodb' && stream.id === 'id' ? '_id' : stream.id
  return streamSpecSchema.parse({
    label: stream.label,
    request: { path: '/' },
    records: '$',
    id: `$['${id}']`,
    relations: (stream.relations ?? []).map((relation) => ({
      type: relation.type,
      target: relation.target,
      field: relation.field,
      direction: relation.direction ?? 'out'
    })),
    ...(stream.deleted ? { deleted: { path: `$['${stream.deleted.column}']`, value: stream.deleted.value } } : {})
  })
}

export type CycleReport = {
  runId?: string
  streams: Record<string, { sent: number; written: number; skipped?: boolean; error?: string }>
  status: 'completed' | 'failed' | 'skipped' | 'paused'
}

type Options = {
  /** RushDB (the platform target). */
  client?: AgentClient
  /** A standalone engine (the engine target). */
  engine?: EngineClient
  config: AgentConfig
  driverFor?: (source: AgentSourceConfig) => SourceDriver
  log?: (message: string) => void
  signal?: AbortSignal
}

/**
 * One agent: connects to the configured sources, registers their streams,
 * and runs sync cycles. Every record is mapped and passed through the
 * stream's field doctrine here, on the customer's host, before it is sent.
 */
export class RushDBAgent {
  private drivers = new Map<string, SourceDriver>()
  private versions: string[] = []
  /** Streams already warned about a key sent differently than before. */
  private warnedKeys = new Set<string>()
  /** Naming warnings already logged (once per stream and paths). */
  private warnedNames = new Set<string>()

  /**
   * How a stream's rows hear of names: two source paths that become one
   * property are a warning (the later value is kept), or a config error when
   * one of them is renamed; a key with no ASCII letter or digit is a warning.
   */
  private namingFor(source: AgentSourceConfig, stream: AgentStreamConfig): NamingOptions {
    const id = streamId(source, stream)
    const renamed = new Set(Object.keys(stream.renames ?? {}))
    // The id and relation fields keep their names (links and external_id are built from them).
    const keyFields = new Set([idColumnOf(source, stream), ...(stream.relations ?? []).map((relation) => relation.field)])
    const warn = (message: string) => {
      if (!this.warnedNames.has(message)) {
        this.warnedNames.add(message)
        this.log(message)
      }
    }
    return {
      renames: stream.renames,
      onCollision: (name, first, second) => {
        const [path, other] = renamed.has(second) ? [second, first] : [first, second]
        if (renamed.has(path)) {
          throw new Error(`${id}: ${path} is renamed in fields but still becomes the property ${name}, as ${other} does; choose another name`)
        }
        const kept = keyFields.has(first) ? first : keyFields.has(second) ? second : undefined
        const rename = kept === second ? first : second
        warn(
          `${id}: ${first} and ${second} both become the property ${name}, so a record keeps only ` +
            `${kept ? `${kept}, which links are built from` : 'one of the values'}; set fields: { ${JSON.stringify(rename)}: { as: <name> } } to keep both`
        )
      },
      onUnnamed: (path) =>
        warn(
          `${id}: ${path} has no ASCII letter or digit and becomes the property value, as every such key does; ` +
            `set fields: { ${JSON.stringify(path)}: { as: <name> } }`
        )
    }
  }
  private readonly log: (message: string) => void

  constructor(private readonly options: Options) {
    this.log = options.log ?? ((message) => console.log(`[rushdb-sync] ${message}`))
  }

  private get config() {
    return this.options.config
  }

  private get client(): AgentClient {
    if (!this.options.client) {
      throw new Error('This needs RushDB (the platform target); the engine target has no connection settings to read or report to')
    }
    return this.options.client
  }

  private audit(entry: Record<string, unknown>) {
    if (this.config.auditLog) {
      appendFileSync(this.config.auditLog, `${JSON.stringify({ at: new Date().toISOString(), ...entry })}\n`)
    }
  }

  async connect(): Promise<string[]> {
    this.versions = []
    for (const source of this.config.sources) {
      for (const stream of source.streams) {
        const renames = Object.entries(stream.renames ?? {})
        if (renames.length) {
          // A renamed property is never a mystery in RushDB: the log says where it comes from.
          this.log(`${streamId(source, stream)}: renames ${renames.map(([path, name]) => `${path} → ${name}`).join(', ')}`)
        }
      }
    }
    for (const source of this.config.sources) {
      const driver = (this.options.driverFor ?? createDriver)(source)
      const version = await driver.connect()
      this.drivers.set(source.name, driver)
      this.versions.push(`${source.name}: ${version}`)
    }
    return this.versions
  }

  async close() {
    for (const driver of this.drivers.values()) {
      await driver.close().catch(() => undefined)
    }
    this.drivers.clear()
  }

  private sourcesSummary() {
    return this.config.sources.map((source) => ({ type: source.type, streams: source.streams.length }))
  }

  /** Tell RushDB which streams exist (labels and field relations), and who is reporting. */
  async register(): Promise<AgentDescription> {
    await this.client.heartbeat({ version: AGENT_VERSION, hostname: hostname(), sources: this.sourcesSummary() })
    return this.client.registerStreams(
      this.config.sources.flatMap((source) =>
        source.streams.map((stream) => ({
          stream: streamId(source, stream),
          label: stream.label,
          relations: (stream.relations ?? []).map((relation) => ({ ...relation, direction: relation.direction ?? 'out' }))
        }))
      )
    )
  }

  /** Profile sampled rows locally and report field names, types and PII findings (never values). */
  async reportFields(sampleSize = 200): Promise<number> {
    const streams = []
    for (const source of this.config.sources) {
      const driver = this.drivers.get(source.name)!
      for (const stream of source.streams) {
        // The names a batch would carry, so the review in RushDB sees renamed fields as they arrive.
        const properties = this.mapRows(source, stream, await driver.sample(stream, sampleSize)).map((mapped) => mapped?.properties ?? {})
        streams.push({
          stream: streamId(source, stream),
          fields: profileFields(properties).map(({ example: _example, ...field }) => field)
        })
      }
    }
    await this.client.reportFields(streams)
    return streams.length
  }

  /**
   * Rows as the default target maps them, before the doctrine: ids and
   * references as the source holds them, renames applied, collisions
   * reported. Undefined for a row without an id.
   */
  mapRows(source: AgentSourceConfig, stream: AgentStreamConfig, rows: Row[]): Array<MappedRecord | undefined> {
    const spec = streamSpecOf(source, stream)
    const id = streamId(source, stream)
    const keyFields = [idColumnOf(source, stream), ...(stream.relations ?? []).map((relation) => relation.field)]
    const naming = this.namingFor(source, stream)
    return rows.map((row) => {
      const normalized = normalizeValue(row) as Row
      for (const field of keyFields) {
        // Keys follow the key encoding: a string stays as it is, even one that reads as a datetime.
        const raw = row[field]
        const sent = normalized[field]
        const key = Array.isArray(raw) && Array.isArray(sent) ? raw.map((item, index) => (typeof item === 'string' ? item : sent[index])) : typeof raw === 'string' ? raw : sent
        if (!this.warnedKeys.has(id) && JSON.stringify(key) !== JSON.stringify(sent)) {
          this.warnedKeys.add(id)
          this.log(
            `${id}: ${field} ${JSON.stringify(key)} is sent as it is now; before rushdb-sync 0.4 it was sent as ${JSON.stringify(sent)}, ` +
              'so records synced before keep that id next to the new ones (docs/sync.md: ids that read as datetimes)'
          )
        }
        normalized[field] = key
      }
      return mapRecord(normalized, spec, naming)
    })
  }

  /** Map rows to records and apply the doctrine; rows that cannot be mapped become errors. */
  prepare(
    source: AgentSourceConfig,
    stream: AgentStreamConfig,
    rows: Row[],
    policy: FieldPolicy,
    hashKey: string
  ): { records: MappedRecord[]; errors: Array<{ message: string }> } {
    const records: MappedRecord[] = []
    const errors: Array<{ message: string }> = []
    for (const mapped of this.mapRows(source, stream, rows)) {
      if (!mapped) {
        errors.push({ message: `A row without ${stream.id}` })
        continue
      }
      const { properties } = applyFieldPolicy(mapped.properties, policy, hashKey)
      records.push({ ...mapped, properties: properties as MappedRecord['properties'], links: [] })
    }
    return { records, errors }
  }

  /** One sync cycle over every enabled stream, checkpointed by RushDB after each acknowledged batch. */
  async cycle(trigger: 'schedule' | 'manual' = 'schedule', full = false): Promise<CycleReport> {
    if (this.options.engine) {
      return this.engineCycle()
    }
    const description = await this.client.describe()
    if (description.connection.paused) {
      return { streams: {}, status: 'paused' }
    }
    const remote = new Map(description.streams.map((stream) => [stream.stream, stream]))
    const { runId, full: runFull } = await this.client.startRun({ trigger, full })
    const report: CycleReport = { runId, streams: {}, status: 'completed' }
    const failedStreams: Array<{ stream: string; error: string }> = []
    this.audit({ event: 'run.started', runId, trigger })

    try {
      for (const source of this.config.sources) {
        const driver = this.drivers.get(source.name)!
        for (const stream of source.streams) {
          const id = streamId(source, stream)
          const state = remote.get(id)
          if (!state?.enabled) {
            report.streams[id] = { sent: 0, written: 0, skipped: true }
            continue
          }
          try {
            report.streams[id] = await this.syncStream(runId, source, stream, driver, state, description.hashKey, full || runFull)
          } catch (error) {
            if (error instanceof AgentApiError && (error.status === 402 || error.status === 410 || error.status === 401)) {
              throw error
            }
            const message = (error as Error).message
            failedStreams.push({ stream: id, error: message })
            report.streams[id] = { sent: 0, written: 0, error: message }
            this.log(`${id} failed: ${message}`)
          }
          this.options.signal?.throwIfAborted()
        }
      }
    } catch (error) {
      report.status = 'failed'
      const message = (error as Error).message
      if (!(error instanceof AgentApiError && error.status === 410)) {
        await this.client.finish(runId, { status: 'failed', error: message }).catch(() => undefined)
      }
      this.audit({ event: 'run.failed', runId, error: message })
      throw error
    }
    const result = await this.client.finish(runId, { status: 'completed', ...(failedStreams.length ? { failedStreams } : {}) })
    report.status = result.status === 'failed' ? 'failed' : 'completed'
    this.audit({ event: 'run.finished', runId, status: result.status, streams: report.streams })
    return report
  }

  private async syncStream(
    runId: string,
    source: AgentSourceConfig,
    stream: AgentStreamConfig,
    driver: SourceDriver,
    remote: RemoteStream,
    hashKey: string,
    full: boolean
  ) {
    const id = streamId(source, stream)
    let position: Position = full ? {} : ((remote.state as Position | null) ?? {})
    // Without a cursor every cycle re-reads the table (upserts are idempotent).
    if (!stream.cursor) {
      position = {}
    } else if (source.type === 'mongodb' && isUntypedPosition(position)) {
      // Its values lost their BSON types and would match nothing: read the stream again (upserts are idempotent).
      this.log(`${id}: the saved position predates typed positions; reading the stream from the start once`)
      position = {}
    }
    let sent = 0
    let written = 0
    for (;;) {
      this.options.signal?.throwIfAborted()
      const rows = await driver.page(stream, position, stream.batchSize)
      if (rows.length === 0) {
        break
      }
      const next = positionAfter(source, stream, driver, rows[rows.length - 1])
      const { records, errors } = this.prepare(source, stream, rows, remote.policy, hashKey)
      const done = rows.length < stream.batchSize
      // A stream without a cursor starts over next cycle; with one, it continues from here.
      const state = stream.cursor ? next : done ? null : next
      const result = await this.client.batch(runId, { stream: id, records, state: state as Record<string, unknown> | null, errors })
      sent += records.length
      written += result.written
      this.audit({ event: 'batch', runId, stream: id, records: records.length, written: result.written })
      position = next
      if (done) {
        break
      }
    }
    return { sent, written }
  }

  /** The engine documents of rows, after the stream's local field doctrine; rows without an id become errors. */
  engineDocuments(source: AgentSourceConfig, stream: AgentStreamConfig, rows: Row[]) {
    const hashKey = this.config.rushdb.target === 'engine' ? this.config.rushdb.hashKey : undefined
    const naming = this.namingFor(source, stream)
    const documents: Array<Record<string, unknown>> = []
    const errors: Array<{ message: string }> = []
    for (const row of rows) {
      const document = engineDocument(source, stream, row, hashKey, naming)
      if (document) {
        documents.push(document)
      } else {
        errors.push({ message: `A row without ${stream.id}` })
      }
    }
    return { documents, errors }
  }

  /**
   * One cycle against a standalone engine: every stream is read in full and
   * merged by `external_id` (re-runs update, never duplicate), then each
   * relation is linked by joining the reference field to the target's
   * `external_id`. A failed request stops the run with the engine's error.
   */
  private async engineCycle(): Promise<CycleReport> {
    const engine = this.options.engine!
    const report: CycleReport = { streams: {}, status: 'completed' }
    this.audit({ event: 'run.started', target: 'engine' })
    try {
      for (const source of this.config.sources) {
        const driver = this.drivers.get(source.name)!
        for (const stream of source.streams) {
          report.streams[streamId(source, stream)] = await this.ingestStream(engine, source, stream, driver)
        }
      }
      const labels = new Map(this.config.sources.flatMap((source) => source.streams.map((stream) => [streamId(source, stream), stream.label])))
      for (const source of this.config.sources) {
        for (const stream of source.streams) {
          for (const relation of stream.relations ?? []) {
            this.options.signal?.throwIfAborted()
            const result = await engine.link({
              relationType: relation.type,
              source: { label: stream.label, property: propertyName(relation.field) },
              target: { label: labels.get(relation.target)!, property: 'external_id' },
              direction: relation.direction ?? 'out'
            })
            this.audit({ event: 'link', stream: streamId(source, stream), type: relation.type, created: result.created, existing: result.skippedExisting })
          }
        }
      }
    } catch (error) {
      report.status = 'failed'
      this.audit({ event: 'run.failed', target: 'engine', error: (error as Error).message })
      throw error
    }
    this.audit({ event: 'run.finished', target: 'engine', status: report.status, streams: report.streams })
    return report
  }

  private async ingestStream(engine: EngineClient, source: AgentSourceConfig, stream: AgentStreamConfig, driver: SourceDriver) {
    const id = streamId(source, stream)
    // The labels this stream's nested records have, read at its first cleanup in the cycle.
    let childLabels: Set<string> | undefined
    const childPrefixes = this.config.sources.flatMap((each) => each.streams.map((other) => childKey(other.label, '', [])))
    let position: Position = {}
    let sent = 0
    let written = 0
    for (;;) {
      this.options.signal?.throwIfAborted()
      const rows = await driver.page(stream, position, stream.batchSize)
      if (rows.length === 0) {
        break
      }
      // Before anything is sent: refuses an id or cursor the next page could not start from.
      const next = positionAfter(source, stream, driver, rows[rows.length - 1])
      const { documents, errors } = this.engineDocuments(source, stream, rows)
      for (const error of errors) {
        this.log(`${id}: ${error.message}`)
      }
      for (const document of documents) {
        const prefix = childPrefixes.find((start) => String(document.external_id).startsWith(start))
        if (prefix) {
          // It begins like a nested record's id of a stream, so the stale-child cleanup could take it for one.
          throw new Error(`${id}: the id ${JSON.stringify(document.external_id)} reads as the id of a nested record of ${prefix.slice(0, -1)}`)
        }
      }
      for (const chunk of ingestChunks(documents)) {
        const retries = engine.retries
        // `rewrite`: a matched record holds exactly what the source holds now, so a field the doctrine drops later is removed too.
        const result = await engine.ingest(stream.label, chunk, { mergeBy: ['external_id'], mergeStrategy: 'rewrite' })
        sent += chunk.length
        written += chunk.length
        // Children these roots no longer hold go, only after a complete ingest without retries. A row without an id
        // is not in `chunk`: it has no children to keep, and it leaves the other rows' cleanup as it is.
        const expected = recordCountOf(chunk)
        const retried = engine.retries !== retries
        const clean = !retried && result.count === expected
        const removed = clean ? await removeStaleChildren(engine, stream.label, chunk, (childLabels ??= await childLabelsBelow(engine, stream.label))) : 0
        if (!clean) {
          this.log(
            `${id}: kept the old nested records of ${chunk.length} rows this cycle (${retried ? 'the ingest was retried' : `${result.count} of ${expected} records ingested`})`
          )
        }
        this.audit({ event: 'batch', target: 'engine', stream: id, records: chunk.length, ingested: result.count, staleChildren: clean ? removed : 'skipped' })
      }
      position = next
      if (rows.length < stream.batchSize) {
        break
      }
    }
    return { sent, written }
  }

  /** Run forever: a cycle every interval set in RushDB, sooner when someone presses Sync now. */
  async runForever(): Promise<void> {
    await this.connect()
    if (this.options.engine && this.config.rushdb.target === 'engine') {
      const interval = this.config.rushdb.intervalMinutes * 60_000
      while (!this.options.signal?.aborted) {
        try {
          const report = await this.cycle()
          this.log(`Run ${report.status}: ${Object.entries(report.streams).map(([id, part]) => `${id} ${part.written}`).join(', ')}`)
        } catch (error) {
          this.log(`Cycle failed: ${(error as Error).message}`)
          if (error instanceof EngineApiError && error.status === 401) {
            throw error
          }
        }
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, interval)
          this.options.signal?.addEventListener('abort', () => (clearTimeout(timer), resolve(undefined)), { once: true })
        })
      }
      await this.close()
      return
    }
    let description = await this.register()
    await this.reportFields().catch((error) => this.log(`Field report failed: ${(error as Error).message}`))
    let lastCycle = 0
    let lastError: string | null = null
    while (!this.options.signal?.aborted) {
      try {
        description = await this.client.heartbeat({
          version: AGENT_VERSION,
          hostname: hostname(),
          sources: this.sourcesSummary(),
          error: lastError
        })
        const due = Date.now() - lastCycle >= description.intervalMinutes * 60_000
        if (!description.connection.paused && (due || description.syncRequested)) {
          lastCycle = Date.now()
          const report = await this.cycle(description.syncRequested ? 'manual' : 'schedule')
          this.log(`Run ${report.runId ?? ''} ${report.status}: ${Object.entries(report.streams).map(([id, part]) => `${id} ${part.written}`).join(', ')}`)
          lastError = null
        }
      } catch (error) {
        lastError = (error as Error).message
        this.log(`Cycle failed: ${lastError}`)
        if (error instanceof AgentApiError && error.status === 401) {
          throw error
        }
      }
      await new Promise((resolve) => setTimeout(resolve, this.config.pollSeconds * 1000))
    }
    await this.close()
  }
}
